import { spawn, type ChildProcess } from 'node:child_process'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, renameSync, writeSync } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { LinkRecord } from '../types/link.js'
import { renderTemplate } from '../scenario/render.js'
import { probePreview } from './agent.js'
import type { Core } from './context.js'
import { templateVars } from './vars.js'

/** 托管服务的时间与次数参数；缺省值面向生产，测试注入更短的值。 */
export interface HostedOptions {
  /** 第 n 次意外退出后等多久再重启（超出表长取最后一项）。 */
  restartDelaysMs?: number[]
  /** 连续意外重启的次数上限；超限记 events.log、通知管理员并停止自动重启。 */
  maxRestarts?: number
  /** 进程连续存活超过这个时长，重启计数清零。 */
  stableMs?: number
  /** 起进程后等端口开始监听的上限。 */
  readyTimeoutMs?: number
  /** 停服务时 SIGTERM 到 SIGKILL 的间隔。 */
  termTimeoutMs?: number
  /** 日志文件超过这个字节数就轮转为 .1（只留一份旧的）。 */
  logMaxBytes?: number
  /** 熔断（停止自动重启）之后多久内 ensure 不再重新拉起；缺省 10 分钟。 */
  failCooldownMs?: number
}

export interface HostedServices {
  /** 链接有效、场景声明了托管服务时确保它在跑：没跑就起并等端口就绪，在跑就沿用。永不抛错。 */
  ensure(link: LinkRecord): Promise<void>
  /** 停掉该链接的托管服务（SIGTERM，超时 SIGKILL）并确认端口释放；没有则无操作。 */
  stop(linkId: string): Promise<void>
  stopAll(): Promise<void>
  /** 门户启动：对仍有效且已登记预览的链接把服务拉起来。 */
  recover(): Promise<void>
}

const LOG_NAME = '.preview-server.log'
/** 托管进程以此退出码表示「链接已结束」（serve.mjs 自检发现门户已收回链接）：不重启，也不当作意外退出。与 scenarios/prd/tools/serve.mjs 的 LINK_ENDED_EXIT 同值，由测试钉住。 */
export const LINK_ENDED_EXIT = 3
/** 托管进程以此退出码表示「拒绝启动」（serve.mjs 发现 --root 的真实路径在工作目录之外）：按拒绝处理（告警、冷却），不退避重启。与 serve.mjs 的 SERVE_REFUSED_EXIT 同值，由测试钉住。 */
export const SERVE_REFUSED_EXIT = 4
export const MINIMAL_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ']

interface LogSink {
  write(chunk: Buffer | string): void
  close(): void
  /** 打不开日志文件（目标是符号链接、不是普通文件等）：此后的写入被丢弃。 */
  readonly refused: boolean
}

interface State {
  linkId: string
  port: number
  log: LogSink
  child: ChildProcess | null
  exited: Promise<void> | null
  stopping: boolean
  failed: boolean
  failedAt: number
  restarts: number
  startedAt: number
  timer: ReturnType<typeof setTimeout> | null
}

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })

/** 命令模板渲染成参数数组：单独成项的 {allow_cidrs} 展开成多项（它是空格分隔的网段表），其余逐项替换。 */
export function renderCommand(template: string[], vars: Record<string, string>): string[] {
  const out: string[] = []
  for (const t of template) {
    if (t === '{allow_cidrs}') out.push(...vars.allow_cidrs.split(' ').filter((x) => x !== ''))
    else out.push(renderTemplate(t, vars))
  }
  return out
}

// O_NOFOLLOW：日志在代理可写的工作区里，目标被换成符号链接时拒绝打开，不以宿主身份写到链接指向的文件；
// O_NONBLOCK：目标被换成没有读端的命名管道时打开立即失败，不阻塞门户。
const LOG_OPEN_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK

/**
 * 日志写入：持有一个追加用的文件描述符，按累计字节数轮转；超过上限先把旧文件轮转成 .1（只留一份旧的），保证单个工作区的日志占用有界。
 * 打开与轮转时目标必须是普通文件，不是就停止写日志（refused），服务本身不受影响。写入出错同样只丢日志。
 */
function appender(path: string, maxBytes: number): LogSink {
  let fd: number | null = null
  let size = 0
  let refused = false
  const open = (): void => {
    try {
      fd = openSync(path, LOG_OPEN_FLAGS, 0o644)
      const st = fstatSync(fd)
      if (!st.isFile()) throw new Error('not a regular file')
      size = st.size
    } catch {
      if (fd !== null) { try { closeSync(fd) } catch { /* 已无效 */ } }
      fd = null
      refused = true
    }
  }
  const close = (): void => {
    if (fd !== null) { try { closeSync(fd) } catch { /* 已无效 */ } fd = null }
  }
  const rotate = (): void => {
    close()
    let st: ReturnType<typeof lstatSync> | null = null
    try { st = lstatSync(path) } catch { /* 文件已不在 */ }
    if (st && !st.isFile()) { refused = true; return }
    if (st) { try { renameSync(path, path + '.1') } catch { refused = true; return } }
    open()
  }
  open()
  return {
    write(chunk) {
      if (fd === null) return
      try {
        const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
        if (size > maxBytes) rotate()
        if (fd === null) return
        writeSync(fd, buf)
        size += buf.length
      } catch { /* 日志写不进去不影响服务 */ }
    },
    close,
    get refused() { return refused },
  }
}

/**
 * 场景声明的托管服务（scenario.json 的 hosted_service）由门户在宿主侧起停，不挂在代理会话的进程树下：
 * 运行器在回合结束时会回收会话派生的全部进程，由代理自己起的预览服务会随之消失。
 * 进程只以参数数组启动、不经 shell，工作目录是链接工作区，环境变量只有 MINIMAL_ENV_KEYS 加门户交给服务的接口地址与密钥（PORTAL_AGENT_API、PORTAL_AGENT_KEY，取自门户自己的配置与链接记录；
 * 不用工作区的 .portal/agent.json，因为那个目录对受限代理可写）。
 * 预览目录在代理可写的工作区里：每次起服务与重启前核对它是工作区根下真实的 preview 目录（不是符号链接、真实位置在工作区内），
 * 不符就不起服务并告警，否则代理把它换成指向工作区外的链接，就能让宿主身份的服务把宿主目录公开。
 * 生命周期：登记预览时起；意外退出按退避重启，连续超限熔断，冷却期内再登记不重起；服务以 LINK_ENDED_EXIT 退出表示链接已结束，不重启；链接收回、到期或门户退出时停。
 */
export function createHostedServices(getCore: () => Core, o: HostedOptions = {}): HostedServices {
  const delays = o.restartDelaysMs ?? [1000, 2000, 5000, 15_000, 30_000]
  const maxRestarts = o.maxRestarts ?? 5
  const stableMs = o.stableMs ?? 60_000
  const readyMs = o.readyTimeoutMs ?? 8000
  const termMs = o.termTimeoutMs ?? 5000
  const logMax = o.logMaxBytes ?? 1024 * 1024
  const cooldownMs = o.failCooldownMs ?? 10 * 60_000
  /** 各链接最近一次发拒绝告警的时间：冷却内的拒绝只记链接事件，不再告警，代理循环 register 刷不了屏。 */
  const refusedAt = new Map<string, number>()
  const states = new Map<string, State>()
  /** 同一链接的 ensure/stop 串行，免得并发登记起出两个进程。 */
  const chains = new Map<string, Promise<unknown>>()
  function serial<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(id) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    chains.set(id, next.catch(() => undefined))
    return next
  }

  const eventLog = (linkId: string, kind: string, text: string): Promise<void> =>
    getCore().stores.events.append(linkId, { kind, text }).then(() => undefined, () => undefined)

  function spawnChild(st: State, argv: string[], cwd: string, extraEnv: Record<string, string>): void {
    const env: Record<string, string> = {}
    for (const k of MINIMAL_ENV_KEYS) { const v = process.env[k]; if (v !== undefined) env[k] = v }
    Object.assign(env, extraEnv)
    const write = (c: Buffer | string): void => { st.log.write(c) }
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    write('[' + new Date().toISOString() + '] 托管服务启动（进程 ' + String(child.pid) + '）：' + argv.join(' ') + '\n')
    st.child = child
    st.startedAt = Date.now()
    child.stdout?.on('data', write)
    child.stderr?.on('data', write)
    st.exited = new Promise<void>((resolve) => {
      let done = false
      const finish = (code: number | null, sig: string | null, err?: Error): void => {
        if (done) return
        done = true
        st.child = null
        write('[' + new Date().toISOString() + '] 托管服务退出：' + (err ? err.message : 'code=' + String(code) + ' signal=' + String(sig)) + '\n')
        resolve()
        if (st.stopping) return
        if (code === LINK_ENDED_EXIT) void onLinkEnded(st)
        else if (code === SERVE_REFUSED_EXIT) void onServeRefused(st)
        else void onUnexpectedExit(st, argv, cwd, extraEnv)
      }
      child.on('error', (e) => { finish(null, null, e) })
      child.on('exit', (code, sig) => { finish(code, sig) })
    })
  }

  /** 服务自检发现链接已结束而退出：不是故障，不重启；链接本身的收回与到期由生命周期流程停服务。 */
  async function onLinkEnded(st: State): Promise<void> {
    st.log.close()
    if (states.get(st.linkId) === st) states.delete(st.linkId)
    await eventLog(st.linkId, 'hosted_service_link_ended', '预览服务确认链接已结束，已退出')
  }

  /** 预览目录不合格的原因（中文）；合格返回 null。要求：是目录而非符号链接，且真实位置恰为真实工作区根下的 preview。 */
  async function previewProblem(link: LinkRecord): Promise<string | null> {
    const ws = link.workspace
    if (!ws) return '链接没有工作区'
    // 只认工作区根下的 preview：命令里的 {preview_dir} 取 ws.preview，二者不是同一位置就拒绝，核对与服务实际使用的是同一个目录。
    const preview = join(ws.root, 'preview')
    if (ws.preview !== undefined && resolve(ws.preview) !== resolve(preview)) return '预览目录不在工作区根下的 preview 位置'
    try {
      const st = await lstat(preview)
      if (st.isSymbolicLink()) return '预览目录是符号链接'
      if (!st.isDirectory()) return '预览目录不是目录'
      if (await realpath(preview) !== join(await realpath(ws.root), 'preview')) return '预览目录的真实位置不在工作区的 preview 位置'
      return null
    } catch (e) { return '预览目录无法核对：' + (e instanceof Error ? e.message : String(e)) }
  }

  /** 拒绝启动：每次都记链接事件；告警（events.log 与系统通知）每个冷却期只发一次。 */
  async function refuse(link: LinkRecord, text: string): Promise<void> {
    await eventLog(link.id, 'hosted_service_refused', text)
    const last = refusedAt.get(link.id)
    if (last !== undefined && Date.now() - last < cooldownMs) return
    refusedAt.set(link.id, Date.now())
    await getCore().alert('hosted_service_failed', link.id, text)
  }

  const refusePreview = (link: LinkRecord, problem: string): Promise<void> =>
    refuse(link, '预览目录不符合要求，托管服务不予启动：' + problem + '（' + link.label + '）')

  /** 服务自己拒绝启动（预览目录越界）：不是故障，不退避重启；记失败时间，冷却内 ensure 不再拉起。 */
  async function onServeRefused(st: State): Promise<void> {
    st.failed = true
    st.failedAt = Date.now()
    st.log.close()
    const link = await getCore().stores.links.get(st.linkId)
    await refuse(link ?? ({ id: st.linkId, label: st.linkId } as LinkRecord), '托管服务自行拒绝启动：预览目录核对未通过，详见托管日志（' + (link?.label ?? st.linkId) + '）')
  }

  async function onUnexpectedExit(st: State, argv: string[], cwd: string, extraEnv: Record<string, string>): Promise<void> {
    const core = getCore()
    if (Date.now() - st.startedAt >= stableMs) st.restarts = 0
    st.restarts += 1
    if (st.restarts > maxRestarts) {
      st.failed = true
      st.failedAt = Date.now()
      st.log.close()
      const link = await core.stores.links.get(st.linkId)
      const text = '预览服务反复意外退出，已停止自动重启（连续 ' + maxRestarts + ' 次）：' + (link?.label ?? st.linkId)
      await eventLog(st.linkId, 'hosted_service_gave_up', text)
      await core.alert('hosted_service_failed', st.linkId, text)
      return
    }
    const wait = delays[Math.min(st.restarts - 1, delays.length - 1)] ?? 1000
    await eventLog(st.linkId, 'hosted_service_restart', '预览服务意外退出，' + wait + ' 毫秒后第 ' + st.restarts + ' 次重启')
    st.timer = setTimeout(() => {
      st.timer = null
      void (async () => {
        if (st.stopping || states.get(st.linkId) !== st) return
        const link = await core.stores.links.get(st.linkId)
        if (!link || link.status !== 'active') { st.log.close(); states.delete(st.linkId); return }
        const problem = await previewProblem(link)
        if (problem) {
          st.failed = true
          st.failedAt = Date.now()
          st.log.close()
          await refusePreview(link, problem)
          return
        }
        spawnChild(st, argv, cwd, extraEnv)
      })().catch(() => undefined)
    }, wait)
    st.timer.unref()
  }

  async function waitReady(st: State): Promise<void> {
    const until = Date.now() + readyMs
    while (Date.now() < until && !st.failed) {
      if (await probePreview(st.port)) return
      if (!st.child && !st.timer) return
      await sleep(100)
    }
  }

  async function doEnsure(link: LinkRecord): Promise<void> {
    const core = getCore()
    const cur = await core.stores.links.get(link.id)
    if (!cur || cur.status !== 'active' || !cur.workspace) return
    const m = core.scenarios().get(cur.scenario)
    const svc = m?.hosted_service
    if (!m || !svc) return
    const problem = await previewProblem(cur)
    if (problem) {
      await doStop(cur.id)
      await refusePreview(cur, problem)
      return
    }
    const existing = states.get(cur.id)
    if (existing && !existing.failed && !existing.stopping && (existing.child || existing.timer)) { await waitReady(existing); return }
    // 熔断后冷却期内不重起：代理反复登记不能绕过「连续意外退出就停」。
    if (existing?.failed && Date.now() - existing.failedAt < cooldownMs) return
    refusedAt.delete(cur.id)
    if (existing) { if (existing.timer) clearTimeout(existing.timer); existing.log.close(); states.delete(cur.id) }
    let argv: string[]
    try { argv = renderCommand(svc.command, templateVars(core, cur, m)) } catch (e) {
      await eventLog(cur.id, 'hosted_service_failed', '托管服务命令无法渲染：' + (e instanceof Error ? e.message : String(e)))
      return
    }
    const cwd = cur.workspace.root
    try { mkdirSync(cwd, { recursive: true }) } catch { /* 工作区不存在时 spawn 会报错并走重启与告警 */ }
    const st: State = {
      linkId: cur.id, port: cur.preview_port, log: appender(join(cwd, LOG_NAME), logMax), child: null, exited: null,
      stopping: false, failed: false, failedAt: 0, restarts: 0, startedAt: Date.now(), timer: null,
    }
    states.set(cur.id, st)
    if (st.log.refused) await eventLog(cur.id, 'hosted_service_log_refused', '服务日志文件不是普通文件（可能是符号链接），已停止写日志')
    // 接口地址与密钥取自门户自己的配置与链接记录，经环境变量交给服务；不走命令行（ps 可见）、不读工作区文件。
    spawnChild(st, argv, cwd, { PORTAL_AGENT_API: core.cfg().agent_api_base, PORTAL_AGENT_KEY: cur.agent_key })
    await eventLog(cur.id, 'hosted_service_started', '预览服务已由门户托管启动（端口 ' + cur.preview_port + '）')
    await waitReady(st)
  }

  async function doStop(linkId: string): Promise<void> {
    const st = states.get(linkId)
    if (!st) return
    st.stopping = true
    if (st.timer) { clearTimeout(st.timer); st.timer = null }
    const child = st.child
    if (child && st.exited) {
      child.kill('SIGTERM')
      const killed = await Promise.race([st.exited.then(() => false), sleep(termMs).then(() => true)])
      if (killed) { child.kill('SIGKILL'); await Promise.race([st.exited, sleep(termMs)]) }
    }
    st.log.close()
    states.delete(linkId)
    // 确认端口释放：给内核一点时间回收监听口。
    let released = false
    for (let i = 0; i < 30 && !released; i++) {
      released = !(await probePreview(st.port))
      if (!released) await sleep(100)
    }
    await eventLog(linkId, 'hosted_service_stopped', released ? '预览服务已停止，端口已释放' : '预览服务已停止，但端口仍可连通')
    if (!released) await getCore().alert('stop_failed', linkId, '预览服务停止后端口 ' + st.port + ' 仍可连通，请检查是否有残留进程')
  }

  const ensure = (link: LinkRecord): Promise<void> =>
    serial(link.id, () => doEnsure(link)).catch((e) => eventLog(link.id, 'hosted_service_failed', '托管服务启动失败：' + (e instanceof Error ? e.message : String(e))))

  return {
    ensure,
    // 链接收回、到期或清理时由外部调用：拒绝告警的冷却记录随之清掉（doEnsure 内部的 doStop 不清，否则每次拒绝都会重置冷却）
    stop: (id) => serial(id, () => { refusedAt.delete(id); return doStop(id) }),
    async stopAll() { await Promise.all([...states.keys()].map((id) => serial(id, () => doStop(id)))) },
    async recover() {
      const core = getCore()
      const jobs: Promise<void>[] = []
      for (const l of await core.stores.links.list()) {
        if (l.status !== 'active' || !core.scenarios().get(l.scenario)?.hosted_service) continue
        if ((await core.stores.artifacts.list(l.id)).some((a) => a.kind === 'preview')) jobs.push(ensure(l))
      }
      await Promise.all(jobs)
    },
  }
}
