import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FakeClock } from '../helpers/fakeClock.js'
import { makeTmp } from '../helpers/tmpData.js'
import { makeGitRepo } from '../helpers/gitFixture.js'
import { httpRequest } from '../helpers/httpClient.js'
import { LINK_ENDED_EXIT, SERVE_REFUSED_EXIT } from '../../src/core/hosted.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const SERVE = path.resolve(here, '../../scenarios/prd/tools/serve.mjs')
const FIXTURES = path.resolve(here, '../fixtures/dw-prd')

interface Service { server: http.Server; listen(): Promise<{ port: number }>; close(): Promise<void> }
interface Mod {
  createPreviewServer(opts: Record<string, unknown>): Service
  ipInCidrs(ip: string, cidrs: unknown[]): boolean
  parseCidr(text: string): unknown
  LINK_ENDED_EXIT: number
  SERVE_REFUSED_EXIT: number
}
let baseHtml = ''
/** 事件走真实的本机 HTTP，假时钟推进后要等请求落地。 */
async function eventsReach(events: unknown[], n: number): Promise<void> {
  for (let i = 0; i < 200 && events.length < n; i++) await new Promise((r) => { setTimeout(r, 10) })
}
const mod = (await import(pathToFileURL(SERVE).href)) as Mod

interface Captured { auth: string | undefined; body: Record<string, string> }

describe('prd 预览服务', () => {
  let root: string
  let cleanup: () => Promise<void>
  let clock: FakeClock
  let svc: Service | null
  let base: string
  let events: Captured[]
  let stub: http.Server
  let stubBase: string
  let stubStatus: number

  async function start(allow: string[] = ['127.0.0.0/8']): Promise<void> {
    svc = mod.createPreviewServer({ root, host: '127.0.0.1', port: 0, allowCidrs: allow, clock, agentConfig: { api: stubBase, key: 'k-secret' }, log: () => {} })
    const addr = await svc.listen()
    base = 'http://127.0.0.1:' + addr.port
  }

  beforeEach(async () => {
    const t = await makeTmp('serve-tool')
    root = path.join(t.dir, 'preview')
    cleanup = t.cleanup
    await mkdir(root, { recursive: true })
    await copyFile(path.join(FIXTURES, 'proto.html'), path.join(root, 'proto.html'))
    baseHtml = await readFile(path.join(FIXTURES, 'proto.html'), 'utf8')
    clock = new FakeClock()
    events = []
    stubStatus = 202
    stub = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/agent/events') events.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, string> })
        res.writeHead(stubStatus, { 'content-type': 'application/json' }).end('{"queued":true,"merged":false}')
      })
    })
    await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r))
    stubBase = 'http://127.0.0.1:' + (stub.address() as net.AddressInfo).port
    svc = null
  })

  afterEach(async () => {
    if (svc) await svc.close()
    await new Promise<void>((r) => { stub.close(() => { r() }); stub.closeAllConnections() })
    await cleanup()
  })

  const page = async (): Promise<string> => readFile(path.join(root, 'proto.html'), 'utf8')
  const withNote = (html: string, note: string): string => html.replace('"global":[]', '"global":[{"id":"g1","text":"' + note + '"}]')
  const save = (body: string, headers: Record<string, string>, url = '/save') =>
    httpRequest('POST', base + url, { headers: { 'content-type': 'text/html; charset=utf-8', referer: base + '/proto.html', ...headers }, body })

  test('dw-prd 页面批注层的请求序列：HEAD 取版本、If-Match 写回、旧版本 409、sendBeacon 的 ?v=', async () => {
    const seq = JSON.parse(await readFile(path.join(FIXTURES, 'sequence.json'), 'utf8')) as { steps: { method: string; url: string; expect: { status: number } }[] }
    const performed: [string, string, number][] = []
    await start()
    const head = await httpRequest('HEAD', base + '/proto.html')
    performed.push(['HEAD', '/proto.html', head.status])
    assert.equal(head.status, 200)
    const v0 = head.headers['x-proto-version']
    assert.match(v0, /^[0-9a-f]{16}$/)

    const html1 = withNote(await page(), 'first')
    const r1 = await save(html1, { 'if-match': v0 })
    performed.push(['POST', '/save', r1.status])
    assert.equal(r1.status, 200)
    const v1 = r1.json<{ ok: boolean; version: string }>().version
    assert.equal(r1.json<{ ok: boolean }>().ok, true)
    assert.equal(await page(), html1)
    assert.equal((await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version'], v1)

    const stale = await save(withNote(html1, 'second'), { 'if-match': v0 })
    performed.push(['POST', '/save', stale.status])
    assert.equal(stale.status, 409)
    const sj = stale.json<{ ok: boolean; error: string; version: string; html: string }>()
    assert.equal(sj.error, 'stale')
    assert.equal(sj.version, v1)
    assert.equal(sj.html, html1)
    assert.equal(await page(), html1)

    const html2 = withNote(html1, 'beacon')
    const beacon = await save(html2, {}, '/save?v=' + v1)
    performed.push(['POST', '/save?v=', beacon.status])
    assert.equal(beacon.status, 200)
    assert.equal(await page(), html2)
    // 夹具 sequence.json 描述的请求序列与本用例实际发出的逐步一致（方法、路径、期望状态）
    assert.deepEqual(performed, seq.steps.map((s): [string, string, number] => [s.method, s.url.replace(/=<.*>$/, '='), s.expect.status]))

    const noVersion = await save(html2, {})
    assert.equal(noVersion.status, 409)
    const notDoc = await save('hello', { 'if-match': beacon.json<{ version: string }>().version })
    assert.equal(notDoc.status, 400)
    const noAnno = await save('<!doctype html><p>没有批注层的页面</p>', { 'if-match': beacon.json<{ version: string }>().version })
    assert.equal(noAnno.status, 400, '是 HTML 但不含批注层标记也拒绝')
    assert.equal(await page(), html2)
  })

  test('写回体超过 32 MiB 返回 413 且不落盘', async () => {
    await start()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    const before = await page()
    const big = '<!doctype html>ANNOTATIONS' + 'x'.repeat(33 * 1024 * 1024)
    const r = await save(big, { 'if-match': v })
    assert.equal(r.status, 413)
    assert.equal(await page(), before)
  })

  test('Referer 指向别的主机时不能借它选写回目标：退回目录默认页（没有则 404）', async () => {
    await start()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    const before = await page()
    const evil = await save(withNote(baseHtml, 'x'), { 'if-match': v, referer: 'http://evil.example/proto.html' })
    assert.equal(evil.status, 404)
    assert.equal(await page(), before)
    const ok = await save(withNote(baseHtml, 'x'), { 'if-match': v })
    assert.equal(ok.status, 200, '同主机的 Referer 正常')
  })

  test('来源网段外 403：写请求被拒且不落盘；网段判定覆盖 IPv4、映射地址与 IPv6', async () => {
    await start(['10.0.0.0/8'])
    const before = await page()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    const r = await save(withNote(before, 'x'), { 'if-match': v })
    assert.equal(r.status, 403)
    assert.equal(await page(), before)

    const cidrs = ['192.168.0.0/16', '10.20.0.0/24', 'fd00::/8'].map((c) => mod.parseCidr(c))
    assert.ok(cidrs.every((c) => c !== null))
    assert.equal(mod.ipInCidrs('192.168.3.4', cidrs), true)
    assert.equal(mod.ipInCidrs('::ffff:192.168.3.4', cidrs), true)
    assert.equal(mod.ipInCidrs('10.20.0.255', cidrs), true)
    assert.equal(mod.ipInCidrs('10.15.1.1', cidrs), false)
    assert.equal(mod.ipInCidrs('172.16.0.1', cidrs), false)
    assert.equal(mod.ipInCidrs('fd12::1', cidrs), true)
    assert.equal(mod.ipInCidrs('fe80::1', cidrs), false)
    assert.equal(mod.ipInCidrs('not-an-ip', cidrs), false)
    assert.equal(mod.ipInCidrs('10.0.0.1', [mod.parseCidr('::/0')]), false, 'IPv4 地址不落入 IPv6 网段')
    assert.equal(mod.ipInCidrs('::1', [mod.parseCidr('0.0.0.0/0')]), false, 'IPv6 地址不落入 IPv4 网段')
    assert.equal(mod.parseCidr('10.0.0.0/33'), null)
    assert.equal(mod.parseCidr('bad/8'), null)
  })

  test('回环只放行只读请求（供门户对预览端口做探测）', async () => {
    await start(['10.0.0.0/8'])
    assert.equal((await httpRequest('HEAD', base + '/proto.html')).status, 200)
  })

  test('Origin 与 Host 不同源 403，同源或不带 Origin 放行', async () => {
    await start()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    const html = withNote(await page(), 'o')
    assert.equal((await save(html, { 'if-match': v, origin: 'http://evil.example' })).status, 403)
    assert.equal((await save(html, { 'if-match': v, 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await save(html, { 'if-match': v, origin: base, 'sec-fetch-site': 'same-origin' })).status, 200)
  })

  test('路径越界一律 404：.. 的各种编码、绝对路径、反斜杠、NUL、点开头文件、指向根外的符号链接', async () => {
    await start()
    await writeFile(path.join(path.dirname(root), 'secret.txt'), 'secret')
    await symlink(path.join(path.dirname(root), 'secret.txt'), path.join(root, 'link.txt'))
    await mkdir(path.join(root, '.portal'))
    await writeFile(path.join(root, '.portal', 'agent.json'), '{"key":"x"}')
    const port = new URL(base).port
    const raw = (target: string): Promise<number> => new Promise((resolve, reject) => {
      const s = net.connect(Number(port), '127.0.0.1', () => { s.write('GET ' + target + ' HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n') })
      let buf = ''
      s.on('data', (d) => { buf += d.toString() })
      s.on('end', () => { resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1])) })
      s.on('error', reject)
    })
    for (const t of ['/../secret.txt', '/%2e%2e/secret.txt', '/%2E%2E%2Fsecret.txt', '/..%2fsecret.txt', '/a/../../secret.txt',
      '/%5c..%5csecret.txt', '/proto.html%00.txt', '/link.txt', '/.portal/agent.json', '/%2eportal/agent.json', '/missing.html']) {
      assert.equal(await raw(t), 404, t)
    }
    assert.equal(await raw('/proto.html'), 200)
    assert.equal(await raw('/'), 404)
    assert.equal((await save('<!doctype html><!-- ANNOTATIONS -->', { referer: base + '/../secret.txt', 'if-match': 'x' }, '/../save')).status, 404)
  })

  test('写回原子：并发写回只有一个成功，其余 409；目录里不留临时文件', async () => {
    await start()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    const bodies = Array.from({ length: 6 }, (_, i) => withNote(baseHtml, 'n' + i))
    const rs = await Promise.all(bodies.map((b) => save(b, { 'if-match': v })))
    const ok = rs.filter((r) => r.status === 200)
    assert.equal(ok.length, 1)
    assert.equal(rs.filter((r) => r.status === 409).length, 5)
    const winner = bodies[rs.findIndex((r) => r.status === 200)]
    assert.equal(await page(), winner)
    assert.deepEqual((await readdir(root)).sort(), ['proto.html'])
  })

  test('去抖：20 秒内连续写回只在最后一次后 20 秒上报一次，文字不含批注内容', async () => {
    await start()
    let v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    for (const note of ['机密批注一', '机密批注二', '机密批注三']) {
      const r = await save(withNote(baseHtml, note), { 'if-match': v })
      assert.equal(r.status, 200)
      v = r.json<{ version: string }>().version
      await clock.advance(10_000)
    }
    assert.equal(events.length, 0)
    await clock.advance(9_999)
    assert.equal(events.length, 0)
    await clock.advance(1)
    await eventsReach(events, 1)
    assert.equal(events.length, 1)
    assert.equal(events[0].auth, 'Bearer k-secret')
    assert.deepEqual(events[0].body, { title: '页面批注', text: '原型 proto.html 有新的页面写回，请用技能取批注、逐条处理并回复；无新批注则无需动作', dedupe_key: 'proto.html' })
    assert.ok(!JSON.stringify(events[0].body).includes('机密'))
    await clock.advance(60_000)
    assert.equal(events.length, 1)
  })

  test('上报失败（5xx）稍后重试；被拒（410）不重试；被 409 拒绝的写回不触发上报', async () => {
    await start()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    assert.equal((await save(withNote(baseHtml, 'a'), { 'if-match': 'stale' })).status, 409)
    await clock.advance(30_000)
    assert.equal(events.length, 0)

    stubStatus = 503
    assert.equal((await save(withNote(baseHtml, 'a'), { 'if-match': v })).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 1)
    assert.equal(events.length, 1)
    stubStatus = 202
    await clock.advance(20_000)
    await eventsReach(events, 2)
    assert.equal(events.length, 2)
    await clock.advance(120_000)
    assert.equal(events.length, 2)

    stubStatus = 410
    const v2 = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    assert.equal((await save(withNote(baseHtml, 'b'), { 'if-match': v2 })).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 3)
    await clock.advance(120_000)
    assert.equal(events.length, 3)
  })

  test('上报被 429 限流时也稍后重试', async () => {
    await start()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    stubStatus = 429
    assert.equal((await save(withNote(baseHtml, 'a'), { 'if-match': v })).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 1)
    assert.equal(events.length, 1)
    stubStatus = 202
    await clock.advance(20_000)
    await eventsReach(events, 2)
    assert.equal(events.length, 2, '429 之后重试了')
  })

  test('多个原型页各自去重、各自写回：save 以 Referer 指向的页面为目标', async () => {
    await mkdir(path.join(root, 'sub'))
    await copyFile(path.join(FIXTURES, 'proto.html'), path.join(root, 'sub', 'b.html'))
    await start()
    const vb = (await httpRequest('HEAD', base + '/sub/b.html')).headers['x-proto-version']
    const r = await httpRequest('POST', base + '/sub/save', { headers: { 'content-type': 'text/html', referer: base + '/sub/b.html', 'if-match': vb }, body: withNote(baseHtml, 'b') })
    assert.equal(r.status, 200)
    assert.equal(await page(), baseHtml)
    assert.ok((await readFile(path.join(root, 'sub', 'b.html'), 'utf8')).includes('"text":"b"'))
    await clock.advance(20_000)
    await eventsReach(events, 1)
    assert.equal(events.length, 1)
    assert.equal(events[0].body.dedupe_key, 'sub/b.html')
  })

  test('关闭时把去抖中的事件立即上报', async () => {
    await start()
    const v = (await httpRequest('HEAD', base + '/proto.html')).headers['x-proto-version']
    await save(withNote(baseHtml, 'a'), { 'if-match': v })
    await svc?.close()
    svc = null
    assert.equal(events.length, 1)
  })
})

describe('serve.mjs 命令行', () => {
  test('参数缺失退出码 2；收到 SIGTERM 干净退出 0', async () => {
    const bad = spawn(process.execPath, [SERVE, '--root', '.'], { stdio: 'ignore' })
    assert.equal(await new Promise((r) => bad.on('exit', (c) => { r(c) })), 2)

    const t = await makeTmp('serve-cli')
    try {
      await copyFile(path.join(FIXTURES, 'proto.html'), path.join(t.dir, 'proto.html'))
      const probe = net.createServer()
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
      const port = (probe.address() as net.AddressInfo).port
      await new Promise<void>((r) => { probe.close(() => { r() }) })
      const child = spawn(process.execPath, [SERVE, '--root', t.dir, '--port', String(port), '--host', '127.0.0.1', '--allow-cidr', '127.0.0.0/8'], { stdio: ['ignore', 'pipe', 'pipe'], cwd: t.dir })
      await new Promise<void>((resolve, reject) => {
        child.stdout.on('data', (d: Buffer) => { if (d.toString().includes('已启动')) resolve() })
        child.on('exit', (c) => { reject(new Error('exited ' + c)) })
      })
      assert.equal((await httpRequest('HEAD', 'http://127.0.0.1:' + port + '/proto.html')).status, 200)
      const exited = new Promise((r) => child.on('exit', (c, s) => { r([c, s]) }))
      child.kill('SIGTERM')
      assert.deepEqual(await exited, [0, null])
    } finally { await t.cleanup() }
  })

  test('链接结束（门户对 whoami 回 410）后服务自行退出；门户回 200 或连不上时继续服务', async () => {
    const t = await makeTmp('serve-alive')
    let status = 200
    const api = http.createServer((req, res) => { res.writeHead(req.url === '/agent/whoami' && req.headers.authorization === 'Bearer k1' ? status : 404).end('{}') })
    await new Promise<void>((r) => api.listen(0, '127.0.0.1', r))
    try {
      const cfgFile = path.join(t.dir, 'agent.json')
      await writeFile(cfgFile, JSON.stringify({ api: 'http://127.0.0.1:' + (api.address() as net.AddressInfo).port, key: 'k1' }))
      const probe = net.createServer()
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
      const port = (probe.address() as net.AddressInfo).port
      await new Promise<void>((r) => { probe.close(() => { r() }) })
      const child = spawn(process.execPath, [SERVE, '--root', t.dir, '--port', String(port), '--host', '127.0.0.1', '--allow-cidr', '127.0.0.0/8', '--agent-config', cfgFile], { stdio: ['ignore', 'pipe', 'pipe'], cwd: t.dir, env: { ...process.env, PREVIEW_ALIVE_CHECK_MS: '150' } })
      let exited = false; const done = new Promise<number | null>((r) => child.on('exit', (c) => { exited = true; r(c) }))
      await new Promise((r) => setTimeout(r, 700))
      assert.equal(exited, false, '门户回 200 时继续服务')
      status = 410
      assert.equal(await done, 3, '链接已结束以固定退出码 3 退出，门户据此不重启')
    } finally { await new Promise<void>((r) => { api.close(() => { r() }) }); await t.cleanup() }
  })

  test('服务在前台运行（不后台化、不写进程号文件）；--root 的真实路径落在工作目录之外时以拒绝专用退出码退出', async () => {
    const t = await makeTmp('serve-fg')
    const outside = await makeTmp('serve-outside')
    try {
      const root = path.join(t.dir, 'preview'); await mkdir(root)
      await copyFile(path.join(FIXTURES, 'proto.html'), path.join(root, 'proto.html'))
      await copyFile(path.join(FIXTURES, 'proto.html'), path.join(outside.dir, 'secret.html'))
      await symlink(outside.dir, path.join(t.dir, 'swapped'))
      const probe = net.createServer()
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
      const port = (probe.address() as net.AddressInfo).port
      await new Promise<void>((r) => { probe.close(() => { r() }) })
      const args = (rootDir: string): string[] => [SERVE, '--root', rootDir, '--port', String(port), '--host', '127.0.0.1', '--allow-cidr', '127.0.0.0/8']

      const bad = spawn(process.execPath, args(path.join(t.dir, 'swapped')), { stdio: ['ignore', 'pipe', 'pipe'], cwd: t.dir })
      let badOut = ''; bad.stderr.on('data', (d: Buffer) => { badOut += d.toString() })
      assert.equal(await new Promise((r) => bad.on('exit', (c) => { r(c) })), SERVE_REFUSED_EXIT, badOut)
      assert.match(badOut, /不在工作目录/)
      await assert.rejects(httpRequest('HEAD', 'http://127.0.0.1:' + port + '/secret.html'), '拒绝启动后端口上没有服务')

      const child = spawn(process.execPath, args(root), { stdio: ['ignore', 'pipe', 'pipe'], cwd: t.dir })
      try {
        await new Promise<void>((resolve, reject) => {
          child.stdout.on('data', (d: Buffer) => { if (d.toString().includes('已启动')) resolve() })
          child.on('exit', (c) => { reject(new Error('exited ' + c)) })
        })
        assert.equal(child.exitCode, null, '启动后进程仍是本命令自己，没有后台化')
        assert.equal((await httpRequest('HEAD', 'http://127.0.0.1:' + port + '/proto.html')).status, 200)
        assert.equal(existsSync(path.join(t.dir, '.preview-server.pid')), false)
      } finally {
        const exited = new Promise((r) => child.on('exit', () => { r(null) }))
        child.kill('SIGTERM'); await exited
      }
    } finally { await t.cleanup(); await outside.cleanup() }
  })
})

test('serve.mjs 与门户各存一份的退出码值相等', () => {
  assert.equal(mod.LINK_ENDED_EXIT, LINK_ENDED_EXIT)
  assert.equal(mod.SERVE_REFUSED_EXIT, SERVE_REFUSED_EXIT)
  assert.notEqual(LINK_ENDED_EXIT, SERVE_REFUSED_EXIT)
})

test('serve.mjs 不再接受 --foreground', async () => {
  const c = spawn(process.execPath, [SERVE, '--root', '.', '--port', '1', '--allow-cidr', '127.0.0.0/8', '--foreground'], { stdio: 'ignore' })
  assert.equal(await new Promise((r) => c.on('exit', (x) => { r(x) })), 2)
})

describe('prd 场景目录', () => {
  const dir = path.resolve(here, '../../scenarios/prd')
  const KNOWN = ['link_id', 'workspace', 'repo', 'inbox', 'preview_dir', 'preview_port', 'allow_cidrs', 'node_path', 'preview_url', 'agent_cli', 'scenario_dir', 'skills_dir', 'ask_wait', 'envelope_tag']
  const read = async (n: string): Promise<string> => readFile(path.join(dir, n), 'utf8')

  const variablesIn = (text: string): string[] => [...text.matchAll(/\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)?)\}/g)].map((m) => m[1])
  const allowed = (v: string): boolean => KNOWN.includes(v) || /^params\.(project|branch)$/.test(v)

  test('三个必需文件存在，scenario.json 符合附录 D，模板变量全部是 eng-spec §2.6 列出的名字', async () => {
    const m = JSON.parse(await read('scenario.json')) as Record<string, unknown> & { params: { key: string; type: string; depends_on?: string }[] }
    assert.equal(m.name, 'prd')
    assert.equal(m.title, 'PRD 与原型对话')
    assert.equal(m.summary, '产品经理和代理对话，写出 PRD 与可点击原型')
    assert.deepEqual(m.params.map((p) => [p.key, p.type, p.depends_on]), [['project', 'dir', undefined], ['branch', 'branch', 'project']])
    assert.deepEqual(m.workspace, { kind: 'git-clone', project_param: 'project', branch_param: 'branch' })
    assert.deepEqual(m.runner, { model: 'sonnet' })
    assert.deepEqual(m.access, { ro: ['{scenario_dir}/tools'] })
    for (const f of ['scenario.json', 'instruction.md', 'client.md']) {
      const unknown = variablesIn(await read(f)).filter((v) => !allowed(v))
      assert.deepEqual(unknown, [], f)
    }
    const instruction = await read('instruction.md')
    assert.ok(!instruction.includes('serve.mjs'), '代理不自己启动预览服务')
    assert.ok(instruction.includes('register --kind preview') && instruction.includes('{preview_dir}') && instruction.includes('{preview_url}'))
    const cmd = (m.hosted_service as { command: string[] }).command
    assert.deepEqual(cmd.slice(0, 2), ['{node_path}', '{scenario_dir}/tools/serve.mjs'])
    for (const flag of ['--root', '--port', '--allow-cidr']) assert.ok(cmd.includes(flag), flag)
    assert.ok(!cmd.includes('--foreground'), '服务只在前台运行，没有这个参数')
    assert.ok(!cmd.includes('--agent-config'), '接口地址与密钥由门户用环境变量交给服务，不读工作区 agent.json')
    assert.ok(instruction.includes('{skills_dir}'))
    for (const secret of ['{token}', '{agent_key}', '{admin_name}']) assert.ok(!instruction.includes(secret))
    assert.ok(!(await read('client.md')).includes('{envelope_tag}'), '信封暗号不进给对方的文本')
  })

  test('经 S1 的 validateParams 与 renderTemplate 通过', async () => {
    const r = await import('../../src/scenario/render.js') as unknown as { renderTemplate(text: string, vars: Record<string, string>): string; validateParams(m: unknown, p: Record<string, string>, cfg: unknown): string[] }
    const vars: Record<string, string> = Object.fromEntries(KNOWN.map((k) => [k, '<' + k + '>']))
    vars['params.project'] = 'demo'
    vars['params.branch'] = 'main'
    for (const f of ['instruction.md', 'client.md', 'scenario.json']) assert.doesNotThrow(() => r.renderTemplate(readFileSync(path.join(dir, f), 'utf8'), vars), f)
    const m = JSON.parse(await read('scenario.json')) as unknown
    const t = await makeTmp('serve-tool-repo')
    try {
      const repo = await makeGitRepo(path.join(t.dir, 'proj'), { 'README.md': '# demo\n' })
      const cfg = { projects: {}, sensitive_patterns: ['.env*'] }
      const local = JSON.parse(JSON.stringify(m)) as { params: { key: string; roots?: string[] }[] }
      local.params.find((p) => p.key === 'project')!.roots = [t.dir] // 声明里的 roots 是开发机目录，这里换成临时目录
      assert.deepEqual(r.validateParams(local, { project: repo, branch: 'main' }, cfg), [], 'roots 内的 git 仓库与分支通过')
      const badBranch = r.validateParams(local, { project: repo, branch: 'no-such-branch' }, cfg)
      assert.equal(badBranch.length, 1); assert.match(badBranch[0], /branch not found/)
      assert.deepEqual(r.validateParams(local, { project: path.join(t.dir) }, cfg), [], 'optional：普通目录可选且不带分支')
      assert.ok(r.validateParams(local, { project: '/', branch: 'main' }, cfg).length > 0, 'roots 之外被拒')
    } finally { await t.cleanup() }
  })
})
