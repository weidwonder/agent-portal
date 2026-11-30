import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, afterEach, before, describe, it } from 'node:test'
import { buildAgentRoutes } from '../../src/http/agent/routes.js'
import type { AgentFacade, RegisterRequest } from '../../src/types/api.js'
import type { AskRequest } from '../../src/types/ask.js'
import { ValidationError } from '../../src/util/errors.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { createStubWorld, stubAgentFacade, type StubWorld } from '../helpers/stubFacades.js'
import { makeTmp, type Tmp } from '../helpers/tmpData.js'
import { serveRoutes, type TestServer } from './support/agentServer.js'

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'agent-cli', 'portal.mjs')
const KEY = 'k'.repeat(64)
const askJson: AskRequest = {
  reason: '需要确认范围', verb: '确认', matter: '导出范围', background: '背景', tried: ['试过 A'],
  questions: [{ header: '范围', question: '导出哪些？', kind: 'single', options: [{ label: '全部', description: '全部' }, { label: '部分', description: '部分' }] }],
}

interface Out { code: number; stdout: string; stderr: string }
function runCli(args: string[], o: { cwd: string; env?: Record<string, string>; stdin?: string }): Promise<Out> {
  return new Promise((ok) => {
    const child = execFile(process.execPath, [CLI, ...args], { cwd: o.cwd, env: { PATH: process.env.PATH ?? '', ...o.env }, encoding: 'utf8' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 99) : 0
      ok({ code, stdout, stderr })
    })
    child.stdin?.end(o.stdin ?? '')
  })
}

let tmp: Tmp
let server: TestServer | undefined
let world: StubWorld
let cwd: string
before(async () => { tmp = await makeTmp('agent-cli') })
after(async () => { await tmp.cleanup() })
afterEach(async () => { await server?.close(); server = undefined })

async function setup(over: Partial<AgentFacade> = {}, link: Parameters<typeof sampleLink>[0] = {}, askWait = 1): Promise<void> {
  world = createStubWorld({ links: [sampleLink({ agent_key: KEY, ...link })] })
  server = await serveRoutes(buildAgentRoutes({ ...stubAgentFacade(world), ...over }, { askCliWaitSeconds: askWait }))
  const root = join(tmp.dir, 'ws-' + Math.random().toString(36).slice(2))
  cwd = join(root, 'repo', 'deep')
  await mkdir(cwd, { recursive: true }); await mkdir(join(root, '.portal'), { recursive: true })
  await writeFile(join(root, '.portal', 'agent.json'), JSON.stringify({ api: server.url, link_id: 'lk_00000001', key: KEY, preview_port: 7310 }))
}

const sleepAbortable = (ms: number, signal: AbortSignal): Promise<void> => new Promise((ok) => { const t = setTimeout(ok, ms); signal.addEventListener('abort', () => { clearTimeout(t); ok() }) })

describe('配置发现', () => {
  it('从当前目录向上找 .portal/agent.json', async () => {
    await setup()
    const r = await runCli(['whoami'], { cwd })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /7310/)
  })
  it('PORTAL_AGENT_CONFIG 优先；找不到配置退出 1 并说明', async () => {
    await setup()
    const lone = join(tmp.dir, 'nowhere'); await mkdir(lone, { recursive: true })
    const none = await runCli(['whoami'], { cwd: lone })
    assert.equal(none.code, 1); assert.match(none.stderr, /agent\.json/)
    const via = await runCli(['whoami'], { cwd: lone, env: { PORTAL_AGENT_CONFIG: join(cwd, '..', '..', '.portal', 'agent.json') } })
    assert.equal(via.code, 0, via.stderr)
  })
  it('未知子命令、无子命令退出 1 并列出可用命令', async () => {
    await setup()
    const r = await runCli(['bogus'], { cwd })
    assert.equal(r.code, 1); assert.match(r.stderr, /ask.*say.*send-file.*register.*event.*whoami/s)
  })
  it('密钥错时退出 1，提示密钥无效，输出里不含密钥', async () => {
    await setup()
    const cfg = join(cwd, '..', '..', '.portal', 'agent.json')
    await writeFile(cfg, JSON.stringify({ api: server!.url, link_id: 'x', key: 'wrong'.repeat(5), preview_port: 7310 }))
    const r = await runCli(['say', '--text', 'hi'], { cwd })
    assert.equal(r.code, 1); assert.ok(!(r.stdout + r.stderr).includes('wrong'.repeat(5)))
  })
})

describe('say', () => {
  it('--text 与 --text-file（容许 BOM），打印 seq', async () => {
    await setup()
    const a = await runCli(['say', '--text', '你好'], { cwd })
    assert.equal(a.code, 0, a.stderr); assert.equal(a.stdout.trim(), '1')
    const f = join(cwd, 'say.txt'); await writeFile(f, '\uFEFF第二句\n多行')
    const b = await runCli(['say', '--text-file', f], { cwd })
    assert.equal(b.stdout.trim(), '2')
    assert.deepEqual(world.messages.get('lk_00000001')?.map((m) => m.text), ['你好', '第二句\n多行'])
  })
  it('缺文字退出 2', async () => {
    await setup()
    assert.equal((await runCli(['say'], { cwd })).code, 2)
    const split = await runCli(['say', '--text', '好的，我去查', '2026', '年的文件'], { cwd })
    assert.equal(split.code, 2, '参数值没加引号被拆开时报错，不静默截断')
    assert.match(split.stderr, /多出参数：2026 年的文件/)
  })
})

describe('ask（AC-014 AC-015 AC-016 命令侧）', () => {
  it('提问并阻塞，答复到达后以可读文本打印并退出 0，附等待期间对方新发的消息', async () => {
    let asked: AskRequest | undefined
    await setup({
      async ask(_l, req) { asked = req; return { ask_id: 'ask_7', hold_sent: true } },
      async awaitAsk(_l, id) {
        assert.equal(id, 'ask_7')
        return { status: 'answered', answers: [{ index: 0, selected: ['全部'], note: '含附件' }], client_messages: [{ ts: '2026-01-01T00:00:00.000Z', text: '对了还有一张图', files: [{ id: 'f_1', name: 'a.png', bytes: 3 }] }] }
      },
    })
    const f = join(cwd, 'ask.json'); await writeFile(f, JSON.stringify(askJson))
    const r = await runCli(['ask', '--file', f], { cwd })
    assert.equal(r.code, 0, r.stderr)
    assert.deepEqual(asked, askJson)
    assert.match(r.stdout, /全部/); assert.match(r.stdout, /含附件/)
    assert.match(r.stdout, /对了还有一张图/); assert.match(r.stdout, /a\.png/)
  })

  it('从标准输入读取问题', async () => {
    await setup()
    world.asks.length = 0
    const r = await runCli(['ask'], { cwd, stdin: JSON.stringify(askJson), env: {} })
    // 桩门面的求助一直 pending：1 秒后 STILL_WAITING
    assert.equal(r.code, 3); assert.match(r.stdout, /STILL_WAITING ask_1/)
    assert.equal(world.asks.length, 1)
  })

  it('单次阻塞不超过 ask_wait：到时 STILL_WAITING 退出 3，--resume 续等取到答复', async () => {
    const waits: number[] = []
    let answered = false
    await setup({
      async awaitAsk(_l, _id, ms, signal) {
        waits.push(ms)
        if (answered) return { status: 'answered', answers: [{ index: 0, selected: ['部分'] }], client_messages: [] }
        await sleepAbortable(ms, signal)
        return { status: 'pending' }
      },
    })
    const t0 = Date.now()
    const first = await runCli(['ask'], { cwd, stdin: JSON.stringify(askJson) })
    assert.equal(first.code, 3); assert.equal(first.stdout.trim(), 'STILL_WAITING ask_1')
    assert.ok(Date.now() - t0 < 5000)
    assert.ok(waits.every((w) => w <= 1000), JSON.stringify(waits))
    answered = true
    const second = await runCli(['ask', '--resume', 'ask_1'], { cwd })
    assert.equal(second.code, 0, second.stderr); assert.match(second.stdout, /部分/)
    assert.equal(world.asks.length, 1) // 续等不再新建求助
  })

  it('被取消：打印 CANCELLED 原因，退出 4', async () => {
    await setup({ async awaitAsk() { return { status: 'cancelled', reason: 'takeover' } } })
    const r = await runCli(['ask'], { cwd, stdin: JSON.stringify(askJson) })
    assert.equal(r.code, 4); assert.equal(r.stdout.trim(), 'CANCELLED takeover')
  })

  it('校验失败：打印逐条具体错误，退出 2，不创建求助', async () => {
    await setup({ async ask() { throw new ValidationError(['题数必须 1–4 题', 'questions[0].header 超过 12 字']) } })
    const r = await runCli(['ask'], { cwd, stdin: JSON.stringify(askJson) })
    assert.equal(r.code, 2)
    assert.match(r.stdout + r.stderr, /题数必须 1–4 题/); assert.match(r.stdout + r.stderr, /header 超过 12 字/)
    assert.equal(world.asks.length, 0)
  })

  it('输入不是 JSON 退出 2，且不发请求', async () => {
    await setup()
    const r = await runCli(['ask'], { cwd, stdin: 'not json' })
    assert.equal(r.code, 2)
    assert.ok(!world.calls.includes('agent.ask'))
  })
})

describe('send-file', () => {
  it('流式上传普通文件，打印 id、字节数与 sha256', async () => {
    await setup()
    const f = join(cwd, 'prd.md'); await writeFile(f, 'hello')
    const r = await runCli(['send-file', f, '--note', '第一版'], { cwd })
    assert.equal(r.code, 0, r.stderr)
    assert.match(r.stdout, /f_00000002/); assert.match(r.stdout, /2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824/)
  })
  it('路径含 .portal 段、目录、不存在、超过上限都拒绝，且不发请求', async () => {
    await setup({}, { limits: { daily_turns: 50, disk_mb: 2048, file_mb: 1, exchange_mb: 500 } })
    const portalDir = join(cwd, '..', '..', '.portal'); const secret = join(portalDir, 'agent.json')
    const big = join(cwd, 'big.bin'); await writeFile(big, Buffer.alloc(1024 * 1024 + 1))
    for (const p of [secret, cwd, join(cwd, 'missing.txt'), big]) {
      const r = await runCli(['send-file', p], { cwd })
      assert.notEqual(r.code, 0, p); assert.ok(!(r.stdout + r.stderr).includes(KEY))
    }
    assert.ok(!world.calls.includes('agent.sendFile'))
  })
})

describe('register（AC-025 命令侧）', () => {
  it('preview：默认用 agent.json 的预览端口，打印完整地址', async () => {
    const seen: RegisterRequest[] = []
    await setup({ async registerArtifact(_l, req) { seen.push(req); return { id: 'art_1', url: 'http://10.0.0.5:7310/proto/a.html', reachable: true } } })
    const r = await runCli(['register', '--kind', 'preview', '--title', '原型', '--note', '说明', '--path', 'proto/a.html'], { cwd })
    assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /http:\/\/10\.0\.0\.5:7310\/proto\/a\.html/)
    assert.deepEqual(seen, [{ kind: 'preview', title: '原型', note: '说明', port: 7310, path: 'proto/a.html' }])
  })
  it('登记非分配端口被服务拒绝：退出 2 并打印原因', async () => {
    await setup({ async registerArtifact() { throw new ValidationError(['端口不是分配给本链接的预览端口']) } })
    const r = await runCli(['register', '--kind', 'preview', '--title', 't', '--note', 'n', '--port', '9999'], { cwd })
    assert.equal(r.code, 2); assert.match(r.stdout + r.stderr, /预览端口/)
  })
  it('file：按文件编号登记；缺参数退出 2', async () => {
    const seen: RegisterRequest[] = []
    await setup({ async registerArtifact(_l, req) { seen.push(req); return { id: 'art_2' } } })
    const r = await runCli(['register', '--kind', 'file', '--title', 'PRD', '--note', 'n', '--file-id', 'f_00000009'], { cwd })
    assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /art_2/)
    assert.deepEqual(seen, [{ kind: 'file', title: 'PRD', note: 'n', file_id: 'f_00000009' }])
    assert.equal((await runCli(['register', '--kind', 'file', '--title', 'PRD'], { cwd })).code, 2)
  })
})

describe('event（AC-046 命令侧）', () => {
  it('上报事件，打印 queued 与 merged', async () => {
    const seen: unknown[] = []
    await setup({ async postEvent(_l, ev) { seen.push(ev); return { queued: true, merged: true } } })
    const r = await runCli(['event', '--title', '页面批注', '--text', '原型有新写回', '--dedupe-key', 'a.html'], { cwd })
    assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /queued/); assert.match(r.stdout, /merged/)
    assert.deepEqual(seen, [{ title: '页面批注', text: '原型有新写回', dedupe_key: 'a.html' }])
  })
  it('超频 429 退出 1 并说明', async () => {
    await setup({ async postEvent() { throw Object.assign(new Error('x'), { status: 429 }) } })
    const r = await runCli(['event', '--title', 't', '--text', 'x'], { cwd })
    assert.equal(r.code, 1); assert.match(r.stdout + r.stderr, /429|频|超/)
  })
})

describe('whoami', () => {
  it('打印预览端口、工作区、可用命令，不打印密钥', async () => {
    await setup({}, { workspace: { root: '/data/ws/x', inbox: '/data/ws/x/inbox', preview: '/data/ws/x/preview' } })
    const r = await runCli(['whoami'], { cwd })
    assert.equal(r.code, 0); assert.match(r.stdout, /7310/); assert.match(r.stdout, /\/data\/ws\/x/)
    for (const c of ['ask', 'say', 'send-file', 'register', 'event']) assert.ok(r.stdout.includes(c), c)
    assert.ok(!r.stdout.includes(KEY))
  })
})
