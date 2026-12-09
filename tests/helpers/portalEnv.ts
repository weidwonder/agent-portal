import { execFile } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { cp, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { loadConfig } from '../../src/config/load.js'
import { createPortal, type Portal, type PortalOptions } from '../../src/core/portal.js'
import { makePasswordHash } from '../../src/http/admin/login.js'
import { startServers, type RunningServers } from '../../src/server.js'
import { FakeRunner } from '../../src/runner/fake.js'
import type { Exec } from '../../src/runner/dwc.js'
import type { PortalConfig } from '../../src/types/config.js'
import { FakeClock } from './fakeClock.js'
import { makeGitRepo } from './gitFixture.js'
import { makeTmp, type Tmp } from './tmpData.js'

const run = promisify(execFile)
export const PASSWORD = 'correct horse battery'
export const CIDRS = ['192.168.0.0/16', '10.20.0.0/24']
/** dw-prd 快照（scripts/preview.mjs 与原型框架），来源见 engineering-context/dependencies/dw-system.md。 */
export const DW_PRD_SKILL = join(import.meta.dirname, '..', 'fixtures', 'dw-prd', 'skill')
export const DW_PRD_PREVIEW = join(DW_PRD_SKILL, 'scripts', 'preview.mjs')
/** 用快照 init + screen 生成的原型页（schema prd-annotations@2，含 SCREENS 与 ANNOTATIONS 分区）。 */
export const PROTOTYPE = join(import.meta.dirname, '..', 'fixtures', 'dw-prd', 'prototype.html')

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => { resolve(p) }) })
  })
}

/** 连续 n 个空闲端口的起点（端口池用）；逐个探测，不保证原子，测试够用。 */
async function freeRange(n: number): Promise<number> {
  for (let tries = 0; tries < 20; tries++) {
    const from = await freePort()
    let ok = true
    for (let i = 1; i < n && ok; i++) {
      ok = await new Promise<boolean>((r) => { const s = createNetServer(); s.once('error', () => { r(false) }); s.listen(from + i, '127.0.0.1', () => { s.close(() => { r(true) }) }) })
    }
    if (ok) return from
  }
  throw new Error('no free port range')
}

export interface Env {
  tmp: Tmp
  clock: FakeClock
  fake: FakeRunner
  portal: Portal
  servers: RunningServers
  cfg: PortalConfig
  project: string
  ports: { client: number; admin: number; agent: number; pool: { from: number; to: number } }
  client: string // http://127.0.0.1:<client>
  admin: string
  agentBase: string
  /** 管理接口请求：自带登录 cookie 与同源 Origin。 */
  api(method: string, path: string, body?: unknown): Promise<{ status: number; json: any; text: string; headers: Headers }>
  close(): Promise<void>
}

export interface EnvOptions {
  /** 覆盖配置里的字段（浅合并到顶层）。 */
  config?: Record<string, unknown>
  /** 不写锚点文件（端口池未装）。 */
  noAnchor?: boolean
  /** 项目仓库的文件。 */
  files?: Record<string, string>
  portal?: Partial<PortalOptions>
  /** 不自动登录管理台。 */
  noLogin?: boolean
}

function withProjectPath(body: unknown, project: string): unknown {
  const b = body as { params?: Record<string, string> } | undefined
  return b?.params?.project === 'Proj' ? { ...b, params: { ...b.params, project } } : body
}

/** 装配一个完整的门户（真实监听端口、假运行器、假时钟、临时数据与项目仓库）。 */
export async function makeEnv(o: EnvOptions = {}): Promise<Env> {
  const tmp = await makeTmp('portal')
  const project = await makeGitRepo(join(tmp.dir, 'proj'), o.files ?? {
    'README.md': '# demo\n', '.env': 'SECRET=1\n', 'docs/a.md': 'old doc\n', 'docs/secret/x.md': 'private\n',
  })
  const skills = join(tmp.dir, 'skills'); await mkdir(skills, { recursive: true })
  // prd 场景的预览服务从 {skills_dir}/dw-prd 载入 preview.mjs：放上 dw-prd 快照
  await symlink(DW_PRD_SKILL, join(skills, 'dw-prd'))
  const [client, admin, agent] = [await freePort(), await freePort(), await freePort()]
  const from = await freeRange(4); const pool = { from, to: from + 3 }
  const anchor = join(tmp.dir, 'anchor')
  const lines: string[] = []
  for (let p = pool.from; p <= pool.to; p++) for (const c of CIDRS) lines.push('pass in proto tcp from ' + c + ' to any port ' + p)
  await writeFile(anchor, o.noAnchor ? '# empty\n' : lines.join('\n') + '\n')
  const raw = {
    public_base: 'http://127.0.0.1:' + client,
    data_dir: join(tmp.dir, 'data'),
    listen: { client: { host: '127.0.0.1', port: client }, admin: { host: '127.0.0.1', port: admin }, agent: { host: '127.0.0.1', port: agent } },
    agent_api_base: 'http://127.0.0.1:' + agent,
    preview_ports: pool,
    inbound: { cidrs: CIDRS, anchor_file: anchor },
    admin: { display_name: '小王', password_hash: makePasswordHash(PASSWORD, { N: 1024 }) },
    runner: { default: 'dwc', dwc: { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats: ['s1'] }, claude: { enabled: false, command: 'claude' } },
    projects: { Proj: { path: project } },
    skills_dir: skills,
    notify: { system: false }, // 测试默认不弹真实系统通知；要测的用例显式打开并注入 notifyExec
    ...(o.config ?? {}),
  }
  const cfgPath = join(tmp.dir, 'config.json')
  await writeFile(cfgPath, JSON.stringify(raw, null, 2))
  const loaded = loadConfig(cfgPath)
  if ('error' in loaded) throw new Error('测试配置不合法：' + loaded.error.join('；'))
  const clock = new FakeClock()
  const fake = new FakeRunner(clock)
  // 启动自检要运行 dwc --help；测试机没有 dwc，默认替身只应答 --help，其余命令仍按「不可用」处理。
  const defaultExec: Exec = async (argv) => {
    if (argv.includes('--help')) return { stdout: 'usage', stderr: '', exitCode: 0 }
    throw new Error('dwc 不可用（测试默认替身）')
  }
  // 场景目录只含 prd：本机 scenarios/ 下可能还有不入仓库的私有场景，测试不依赖它们。
  const scenariosDir = join(tmp.dir, 'scenarios')
  if (!o.portal?.scenariosDir) await cp(join(import.meta.dirname, '..', '..', 'scenarios', 'prd'), join(scenariosDir, 'prd'), { recursive: true })
  // plain：没有 dir 与 project 参数的 empty-dir 场景，往来文件留在门户 data/（transfer 的回落路径与旧链接布局）。
  if (!o.portal?.scenariosDir) {
    const plain = join(scenariosDir, 'plain'); await mkdir(plain, { recursive: true })
    await writeFile(join(plain, 'scenario.json'), JSON.stringify({ name: 'plain', title: '无目录场景', summary: '往来文件回落到门户 data', card: { description: 'd', artifacts: [], notes: [] }, params: [], workspace: { kind: 'empty-dir' } }))
    await writeFile(join(plain, 'instruction.md'), '# 任务\n'); await writeFile(join(plain, 'client.md'), '# 对方\n')
  }
  // prd 的 roots 指向开发机上的真实目录；测试里换成项目仓库所在的临时目录，其余声明不动。
  const mf = join(o.portal?.scenariosDir ?? scenariosDir, 'prd', 'scenario.json')
  const man = await readFile(mf, 'utf8').then((t) => JSON.parse(t) as { params: { key: string; type: string; roots?: string[] }[] }, () => undefined)
  const dirParam = man?.params.find((p) => p.key === 'project' && p.type === 'dir')
  if (man && dirParam) { dirParam.roots = [tmp.dir]; await writeFile(mf, JSON.stringify(man, null, 2)) }
  const portal = await createPortal({ config: loaded.config, configPath: cfgPath, clock, fakeRunner: fake, exec: defaultExec, scenariosDir, ...(o.portal ?? {}) })
  await portal.start()
  const servers = await startServers(portal, loaded.config.listen)
  const adminBase = 'http://127.0.0.1:' + admin
  let cookie = ''
  const api: Env['api'] = async (method, path, rawBody) => {
    const body = path === '/links' && method === 'POST' ? withProjectPath(rawBody, project) : rawBody
    const res = await fetch(adminBase + '/admin/api' + path, {
      method, redirect: 'manual',
      headers: { origin: adminBase, ...(cookie ? { cookie } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: unknown = null
    try { json = JSON.parse(text) } catch { /* 非 JSON 响应 */ }
    return { status: res.status, json, text, headers: res.headers }
  }
  const env: Env = {
    tmp, clock, fake, portal, servers, cfg: loaded.config, project, ports: { client, admin, agent, pool },
    client: 'http://127.0.0.1:' + client, admin: adminBase, agentBase: 'http://127.0.0.1:' + agent, api,
    async close() {
      // 任一步失败都不应盖住测试本身的断言错误
      await servers.close().catch(() => undefined)
      await portal.stop().catch(() => undefined)
      await tmp.cleanup().catch(() => undefined)
    },
  }
  if (!o.noLogin) {
    const res = await fetch(adminBase + '/admin/api/login', { method: 'POST', headers: { origin: adminBase, 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })
    if (res.status !== 200) throw new Error('登录失败 ' + res.status)
    cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]
  }
  return env
}

/** 请求里 params.project 写 'Proj' 即项目仓库：prd 的项目是目录参数，env.api 在发出前换成仓库绝对路径。 */
export const prdRequest = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  scenario: 'prd', params: { project: 'Proj', branch: 'main' }, label: '产品经理甲', ttl_days: 14, runner: 'fake', exclude_paths: ['docs/secret'], ...over,
})

/** 真实时间等待条件成立；每轮推进假时钟（驱动回合轮询与定时器）。 */
export async function drive(env: Pick<Env, 'clock'>, cond: () => boolean | Promise<boolean>, opts: { stepMs?: number; tries?: number; what?: string } = {}): Promise<void> {
  const { stepMs = 1000, tries = 200, what = '条件' } = opts
  for (let i = 0; i < tries; i++) {
    if (await cond()) return
    await env.clock.advance(stepMs)
    await new Promise((r) => { setTimeout(r, 15) })
  }
  throw new Error('等待超时：' + what)
}

/** 以代理的身份在会话工作目录里运行真实代理命令（agent-cli/portal.mjs）。 */
export async function agentCli(cwd: string, args: string[], input?: string): Promise<{ stdout: string; stderr: string; code: number }> {
  const cli = join(import.meta.dirname, '..', '..', 'agent-cli', 'portal.mjs')
  try {
    const p = run(process.execPath, [cli, ...args], { cwd, ...(input !== undefined ? {} : {}) })
    if (input !== undefined) p.child.stdin?.end(input)
    const r = await p
    return { stdout: r.stdout, stderr: r.stderr, code: 0 }
  } catch (e) {
    const x = e as { stdout?: string; stderr?: string; code?: number }
    return { stdout: x.stdout ?? '', stderr: x.stderr ?? '', code: typeof x.code === 'number' ? x.code : 1 }
  }
}

/** 客户端请求：直接对客户端口。 */
export async function http(base: string, method: string, path: string, opts: { headers?: Record<string, string>; body?: string | Uint8Array } = {}): Promise<{ status: number; text: string; json: any; headers: Headers; bytes: Buffer }> {
  const res = await fetch(base + path, { method, headers: opts.headers, ...(opts.body !== undefined ? { body: typeof opts.body === 'string' ? opts.body : Buffer.from(opts.body) } : {}), redirect: 'manual' })
  const bytes = Buffer.from(await res.arrayBuffer())
  const text = bytes.toString('utf8')
  let json: unknown = null
  try { json = JSON.parse(text) } catch { /* 非 JSON */ }
  return { status: res.status, text, json, headers: res.headers, bytes }
}

export interface NewLink { id: string; token: string; key: string; tag: string; root: string; port: number; base: string; link: any }

/** 经管理接口建一条 prd 链接，并读出落盘的令牌、密钥、暗号。 */
export async function newLink(env: Env, over: Record<string, unknown> = {}): Promise<NewLink> {
  const r = await env.api('POST', '/links', prdRequest(over))
  if (r.status !== 201) throw new Error('建链接失败 ' + r.status + ' ' + r.text)
  const id: string = r.json.link.id
  const disk = JSON.parse(await readFile(join(env.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
  return { id, token: disk.token, key: disk.agent_key, tag: disk.envelope_tag, root: join(env.cfg.data_dir, 'workspaces', id), port: disk.preview_port, base: '/l/' + disk.token, link: r.json.link }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })
