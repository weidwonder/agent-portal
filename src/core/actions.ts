import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import type { LinkId, LinkRecord } from '../types/link.js'
import type { HostAction } from '../types/scenario.js'
import { EngineError } from '../util/errors.js'
import type { Core } from './context.js'
import { MINIMAL_ENV_KEYS, renderCommand } from './hosted.js'
import { templateVars } from './vars.js'

export const ACTION_DEFAULTS = { timeout_s: 60, max_output_kb: 16, max_per_minute: 30 } as const
const RATE_WINDOW_MS = 60_000
/** 进程退出后等管道关闭的宽限；孙进程仍持有管道时不无限等。 */
const CLOSE_GRACE_MS = 300

export interface ActionResult {
  /** 动作进程的退出码；超时被杀为 null。 */
  exit_code: number | null
  /** stdout 与 stderr 合并，超过 max_output_kb 截断。 */
  output: string
  timed_out?: true
}

export interface HostActions {
  /**
   * 以宿主身份执行场景声明的动作（eng-spec §4.12）。链接非 active 抛 410，未声明抛 404，超频抛 429；
   * 同一链接的动作串行执行。input 是代理给的 JSON 对象，原文经标准输入交给动作进程。
   */
  run(link: LinkRecord, name: string, input: Record<string, unknown>): Promise<ActionResult>
}

/**
 * 宿主动作执行器：命令只以参数数组启动、不经 shell；环境变量只有 MINIMAL_ENV_KEYS 加 PORTAL_LINK_ID、PORTAL_PARAMS、PORTAL_WORKSPACE、
 * PORTAL_AGENT_API、PORTAL_AGENT_KEY（取自门户配置与链接记录，不读工作区文件）；工作目录是链接工作区；
 * 超时杀整个进程组。{scenario_data} 目录由门户建（0700），不进代理的可读写限定目录。
 */
export function createHostActions(getCore: () => Core): HostActions {
  const calls = new Map<string, number[]>() // 链接编号\0动作名 → 最近一分钟的调用时刻
  const chains = new Map<LinkId, Promise<unknown>>()

  function serial<T>(id: LinkId, fn: () => Promise<T>): Promise<T> {
    const prev = chains.get(id) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    chains.set(id, next.catch(() => undefined))
    return next
  }

  function admit(core: Core, id: LinkId, name: string, limit: number): void {
    const now = core.clock.now().getTime()
    const key = id + '\0' + name
    const times = (calls.get(key) ?? []).filter((t) => t > now - RATE_WINDOW_MS)
    if (times.length >= limit) { calls.set(key, times); throw new EngineError(429, 'too many action calls') }
    times.push(now)
    calls.set(key, times)
  }

  async function exec(core: Core, link: LinkRecord, name: string, a: HostAction, inputText: string): Promise<ActionResult> {
    const m = core.scenarios().get(link.scenario)!
    const vars = templateVars(core, link, m)
    const argv = renderCommand(a.command, vars)
    await mkdir(vars.scenario_data, { recursive: true, mode: 0o700 })
    const root = vars.workspace
    const env: Record<string, string> = {}
    for (const k of MINIMAL_ENV_KEYS) { const v = process.env[k]; if (v !== undefined) env[k] = v }
    Object.assign(env, {
      PORTAL_LINK_ID: link.id, PORTAL_PARAMS: JSON.stringify(link.params), PORTAL_WORKSPACE: root,
      PORTAL_AGENT_API: core.cfg().agent_api_base, PORTAL_AGENT_KEY: link.agent_key,
    })
    const maxBytes = (a.max_output_kb ?? ACTION_DEFAULTS.max_output_kb) * 1024
    const timeoutS = a.timeout_s ?? ACTION_DEFAULTS.timeout_s
    const started = Date.now()
    const result = await new Promise<ActionResult>((resolve) => {
      const chunks: Buffer[] = []
      let size = 0
      let truncated = false
      let timedOut = false
      let done = false
      let exitCode: number | null = null
      const finish = (code: number | null, extra = ''): void => {
        if (done) return
        done = true
        clearTimeout(killTimer)
        let output = Buffer.concat(chunks).toString('utf8')
        if (truncated) output += '\n[输出已截断，超过 ' + maxBytes / 1024 + ' KB]'
        if (timedOut) output += '\n[超时：超过 ' + timeoutS + ' 秒，已终止]'
        output += extra
        resolve({ exit_code: timedOut ? null : code, output, ...(timedOut ? { timed_out: true as const } : {}) })
      }
      const onData = (c: Buffer): void => {
        if (size >= maxBytes) { truncated = true; return }
        const room = maxBytes - size
        chunks.push(c.length > room ? c.subarray(0, room) : c)
        size += Math.min(c.length, room)
        if (c.length > room) truncated = true
      }
      const child = spawn(argv[0], argv.slice(1), { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true })
      const killGroup = (): void => {
        try { if (child.pid) process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }
      }
      const killTimer = setTimeout(() => { timedOut = true; killGroup() }, timeoutS * 1000)
      child.stdout?.on('data', onData)
      child.stderr?.on('data', onData)
      child.stdin?.on('error', () => { /* 进程不读输入就退出 */ })
      child.stdin?.end(inputText)
      child.on('error', (e) => { finish(127, '无法启动动作进程（' + ((e as NodeJS.ErrnoException).code ?? 'error') + '）') })
      child.on('exit', (code) => { exitCode = code ?? 1; setTimeout(() => { killGroup(); finish(exitCode) }, CLOSE_GRACE_MS) })
      child.on('close', (code) => { finish(code ?? exitCode ?? 1) })
    })
    const ms = Date.now() - started
    await core.stores.events.append(link.id, {
      kind: 'host_action', text: name + ' 退出码 ' + String(result.exit_code) + '，' + ms + ' 毫秒',
      data: { action: name, exit_code: result.exit_code, ms, input_bytes: Buffer.byteLength(inputText), output_bytes: Buffer.byteLength(result.output), input: inputText },
    }).catch(() => undefined)
    return result
  }

  return {
    async run(link, name, input) {
      const core = getCore()
      const cur = await core.stores.links.get(link.id)
      if (!cur || cur.status !== 'active') throw new EngineError(410, 'link not active')
      const a = core.scenarios().get(cur.scenario)?.host_actions
      const action = a && Object.hasOwn(a, name) ? a[name] : undefined
      if (!action) throw new EngineError(404, 'action not declared')
      admit(core, cur.id, name, action.max_per_minute ?? ACTION_DEFAULTS.max_per_minute)
      const inputText = JSON.stringify(input)
      return serial(cur.id, async () => {
        const again = await core.stores.links.get(cur.id)
        if (!again || again.status !== 'active') throw new EngineError(410, 'link not active')
        return exec(core, again, name, action, inputText)
      })
    },
  }
}
