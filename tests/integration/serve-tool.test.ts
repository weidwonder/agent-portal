import { test, describe, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { FakeClock } from '../helpers/fakeClock.js'
import { makeTmp } from '../helpers/tmpData.js'
import { makeGitRepo } from '../helpers/gitFixture.js'
import { httpRequest } from '../helpers/httpClient.js'
import { LINK_ENDED_EXIT, SERVE_REFUSED_EXIT } from '../../src/core/hosted.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const SERVE = path.resolve(here, '../../scenarios/prd/tools/serve.mjs')
const FIXTURES = path.resolve(here, '../fixtures/dw-prd')
const PROTOTYPE = path.join(FIXTURES, 'prototype.html')
const DW_PRD = path.join(FIXTURES, 'skill', 'scripts', 'preview.mjs')

interface Service { server: http.Server; listen(): Promise<{ port: number }>; close(): Promise<void> }
interface Mod {
  createPreviewServer(opts: Record<string, unknown>): Service
  loadDwPrd(file: string): Promise<Record<string, unknown>>
  annoBaseFor(urlPath: string): string
  injectAnnoBase(html: string, base: string): string
  eventKey(rel: string): string
  ipInCidrs(ip: string, cidrs: unknown[]): boolean
  parseCidr(text: string): unknown
  LINK_ENDED_EXIT: number
  SERVE_REFUSED_EXIT: number
}
/** 事件走真实的本机 HTTP，假时钟推进后要等请求落地。 */
async function eventsReach(events: unknown[], n: number): Promise<void> {
  for (let i = 0; i < 200 && events.length < n; i++) await new Promise((r) => { setTimeout(r, 10) })
}
const mod = (await import(pathToFileURL(SERVE).href)) as Mod
const dwPrd = await mod.loadDwPrd(DW_PRD)

interface Captured { auth: string | undefined; body: Record<string, string> }
type J = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

const C1 = 'aaaaaaaa'
const C2 = 'bbbbbbbb'
const me = (client: string, name: string) => ({ client, name, claim: false })
const fb = (uid: string, text: string, over: J = {}) => ({ uid, text, at: '2026-12-09T01:00:00.000Z', ...over })
/** 页面提交的同步请求体：只有批注数据，这里用全局反馈（不需要锚点）。 */
const syncBody = (m: J, global: J[] = [], extra: J = {}) => ({ schema: 'prd-annotations@2', layout: null, me: m, data: { items: [], global, replies: [], deleted: [], ...extra } })
const readData = (html: string): J => JSON.parse(/id="anno-data">([\s\S]*?)<\/script>/.exec(html)![1])
const metas = (html: string): string[] => html.match(/<meta name="anno-base"[^>]*>/g) ?? []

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
  let stubMerged: boolean
  let stubQueued: boolean
  let now: number

  async function start(allow: string[] = ['127.0.0.0/8'], o: Record<string, unknown> = {}): Promise<void> {
    svc = mod.createPreviewServer({ root, host: '127.0.0.1', port: 0, allowCidrs: allow, clock, now: () => now, dwPrd, agentConfig: { api: stubBase, key: 'k-secret' }, log: () => {}, ...o })
    const addr = await svc.listen()
    base = 'http://127.0.0.1:' + addr.port
  }

  beforeEach(async () => {
    const t = await makeTmp('serve-tool')
    root = path.join(t.dir, 'preview')
    cleanup = t.cleanup
    await mkdir(root, { recursive: true })
    await copyFile(PROTOTYPE, path.join(root, 'proto.html'))
    clock = new FakeClock()
    events = []
    stubStatus = 202
    stubMerged = false
    stubQueued = true
    now = Date.parse('2026-12-09T02:00:00.000Z')
    stub = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        if (req.url === '/agent/events') events.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, string> })
        res.writeHead(stubStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ queued: stubQueued, merged: stubMerged }))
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

  const disk = async (rel = 'proto.html'): Promise<string> => readFile(path.join(root, rel), 'utf8')
  const status = async (page = '/proto.html', client = ''): Promise<J> => (await httpRequest('GET', base + '/__anno/status?page=' + encodeURIComponent(page) + '&client=' + client)).json<J>()
  const sync = (body: unknown, page = '/proto.html', headers: Record<string, string> = {}) =>
    httpRequest('POST', base + '/__anno/sync?page=' + encodeURIComponent(page), { headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const ask = (page = '/proto.html', headers: Record<string, string> = {}) =>
    httpRequest('POST', base + '/__anno/ask?page=' + encodeURIComponent(page), { headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ client: C1 }) })

  test('发出的原型页：换上当前框架、打序号戳、按深度写入批注接口前缀；磁盘不变；非原型页原样', async () => {
    await mkdir(path.join(root, 'sub', 'deep'), { recursive: true })
    await copyFile(PROTOTYPE, path.join(root, 'sub', 'b.html'))
    await copyFile(PROTOTYPE, path.join(root, 'sub', 'deep', 'index.html'))
    await writeFile(path.join(root, 'plain.html'), '<!doctype html><head><title>x</title></head><p>不是原型</p>')
    await start()
    const before = await disk()
    const r = await httpRequest('GET', base + '/proto.html')
    assert.equal(r.status, 200)
    assert.match(r.text, /data-anno-pos="\d+:[0-9a-f]{8}"/, '带序号戳')
    assert.deepEqual(metas(r.text), ['<meta name="anno-base" content="./">'])
    assert.ok(r.text.includes(await readFile(path.join(FIXTURES, 'skill', 'assets', 'templates', 'ui-prototype-framework', 'anno.js'), 'utf8')), '带当前框架')
    assert.equal(r.headers['x-proto-version'], createHash('sha256').update(before).digest('hex').slice(0, 16), '版本是磁盘字节的哈希')
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.equal(Number(r.headers['content-length']), Buffer.byteLength(r.text))
    assert.equal(await disk(), before, '磁盘文件不变')
    for (const [url, want] of [['/sub/b.html', '../'], ['/sub/deep/', '../../'], ['/sub/deep', '../'], ['/sub/deep/index.html', '../../']]) {
      assert.deepEqual(metas((await httpRequest('GET', base + url)).text), ['<meta name="anno-base" content="' + want + '">'], url)
    }
    const head = await httpRequest('HEAD', base + '/sub/b.html')
    assert.equal(head.status, 200); assert.equal(head.text, '')
    assert.equal((await httpRequest('GET', base + '/plain.html')).text, '<!doctype html><head><title>x</title></head><p>不是原型</p>', '非原型页原样')
    // 前缀计算与注入的边界
    assert.deepEqual(['/', '/a.html', '/sub', '/sub/', '/a/b/c.html', '/a%2Fb.html'].map(mod.annoBaseFor), ['./', './', './', '../', '../../', './'])
    assert.equal(mod.injectAnnoBase('<head><meta name="anno-base" content="./"></head>', '../'), '<head><meta name="anno-base" content="../"></head>', '已有的就地替换')
    assert.equal(mod.injectAnnoBase('<header></header>', './'), '<meta name="anno-base" content="./"><header></header>')
    assert.equal(mod.injectAnnoBase('<!doctype html>\n<p>x</p>', './'), '<!doctype html><meta name="anno-base" content="./">\n<p>x</p>', '没有 <head> 时插在 doctype 之后')
  })

  test('dw-prd 的 renderServedPage 不写前缀（4.1.0 及更早）时服务自己写入，仍只有一个', async () => {
    const old = { ...dwPrd, renderServedPage: async (h: string, cb: unknown) => (await (dwPrd.renderServedPage as (h: string, cb: unknown) => Promise<string>)(h, cb)).replace(/<meta name="anno-base"[^>]*>/g, '') }
    await start(['127.0.0.0/8'], { dwPrd: old })
    assert.deepEqual(metas((await httpRequest('GET', base + '/proto.html')).text), ['<meta name="anno-base" content="./">'])
    assert.throws(() => mod.createPreviewServer({ root, port: 0, allowCidrs: ['127.0.0.0/8'], dwPrd: { renderServedPage: () => '' } }), /dwPrd/)
    const fake = path.join(root, 'old-preview.mjs')
    await writeFile(fake, 'export function renderServedPage () {}\n')
    await assert.rejects(mod.loadDwPrd(fake), /缺少导出 writeAnnotations、isPrototype、layoutHash、contentHash/)
  })

  test('status：可写、版本与指纹、没有作者权限、有代理接口才显示让 AI 调整；页面不存在 404，非原型只读', async () => {
    await writeFile(path.join(root, 'plain.html'), '<p>x</p>')
    await start()
    const s = await status()
    const html = await disk()
    assert.deepEqual({ ...s, layout: undefined, content: undefined }, {
      ok: true, protocol: 1, mode: 'portal', writable: true, canEditAll: false, askAi: true,
      version: createHash('sha256').update(html).digest('hex').slice(0, 16), layout: undefined, content: undefined, people: [], me: null,
    })
    assert.equal(s.layout, dwPrd.layoutHash && (dwPrd.layoutHash as (h: string) => string)(html))
    assert.equal(s.content, (dwPrd.contentHash as (h: string) => string)(html))
    assert.equal((await status('/plain.html')).writable, false)
    const missing = await httpRequest('GET', base + '/__anno/status?page=%2Fnope.html')
    assert.equal(missing.status, 404); assert.equal(missing.json<J>().error, 'page_not_found')
    for (const p of ['/../secret.txt', '/%2e%2e/x', '/.portal/agent.json']) assert.equal((await httpRequest('GET', base + '/__anno/status?page=' + encodeURIComponent(p))).status, 404, p)
    await svc!.close(); svc = null
    await start(['127.0.0.0/8'], { agentConfig: null })
    assert.equal((await status()).askAi, false, '没有代理接口时不显示让 AI 调整')
  })

  test('sync：写进批注块、署名、版本随磁盘变；重复提交无变化；status 认出本人', async () => {
    await start()
    const v0 = (await status()).version
    const r = await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', '导出要带筛选条件')]))
    assert.equal(r.status, 200, r.text)
    const j = r.json<J>()
    assert.equal(j.ok, true); assert.equal(j.changed, true)
    assert.notEqual(j.version, v0)
    assert.deepEqual(j.me, { name: '王工', prefix: '王', renamed: false })
    const data = readData(await disk())
    assert.deepEqual(data.global.map((g: J) => [g.text, g.mark, g.from.client, g.from.addr]), [['导出要带筛选条件', '王1', C1, '127.0.0.1']], '来源地址取自连接')
    const s = await status('/proto.html', C1)
    assert.equal(s.version, j.version)
    assert.deepEqual(s.me, { name: '王工', prefix: '王' })
    assert.deepEqual(s.people, [{ name: '王工', prefix: '王' }])
    const again = await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', '导出要带筛选条件')]))
    assert.equal(again.json<J>().changed, false)
    assert.equal(again.json<J>().version, j.version)
  })

  test('版本冲突：基于旧版本的页面提交与别人的批注合并、不覆盖；改删别人的被忽略并列入 denied（没有作者权限）', async () => {
    await start()
    const a = await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', '王工的意见')]))
    assert.equal(a.status, 200)
    // 李四的页面还停在王工写入之前：只提交自己的，并想删掉、改掉王工那条
    const b = await sync(syncBody(me(C2, '李四'), [fb(C2 + '-1', '李四的意见'), fb(C1 + '-1', '李四改的', { editedAt: '2027-01-01T00:00:00.000Z' })], { deleted: [{ uid: C1 + '-1', at: '2026-12-09T02:00:00.000Z' }] }))
    assert.equal(b.status, 200, b.text)
    const bj = b.json<J>()
    assert.deepEqual(bj.data.global.map((g: J) => g.text).sort(), ['李四的意见', '王工的意见'], '响应带回合并后的全部批注')
    assert.ok(bj.denied.some((x: J) => x.uid === C1 + '-1'), '改删别人的列入 denied')
    const data = readData(await disk())
    assert.deepEqual(data.global.map((g: J) => [g.text, g.mark]).sort(), [['李四的意见', '李1'], ['王工的意见', '王1']])
    assert.deepEqual(data.deleted, [])
    assert.equal(bj.version, (await status()).version)
  })

  test('多页面：page 参数相对预览根定位文件，各自写回、各自去重上报', async () => {
    await mkdir(path.join(root, 'sub'))
    await copyFile(PROTOTYPE, path.join(root, 'sub', 'b.html'))
    await start()
    const before = await disk()
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', '子目录页的意见')]), '/sub/b.html')).status, 200)
    assert.equal(await disk(), before, '根下那页不动')
    assert.deepEqual(readData(await disk('sub/b.html')).global.map((g: J) => g.text), ['子目录页的意见'])
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-2', '根页的意见')]))).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 2)
    assert.deepEqual(events.map((e) => e.body.dedupe_key).sort(), ['proto.html', 'sub/b.html'])
  })

  test('sync 的拒绝：非原型 403 read_only_page、请求体不是 JSON 或批注数据不合法 400、超过 32 MiB 413，文件都不变', async () => {
    await writeFile(path.join(root, 'plain.html'), '<p>x</p>')
    await start()
    const before = await disk()
    const ro = await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', 'x')]), '/plain.html')
    assert.equal(ro.status, 403); assert.equal(ro.json<J>().error, 'read_only_page')
    const notJson = await httpRequest('POST', base + '/__anno/sync?page=%2Fproto.html', { headers: { 'content-type': 'application/json' }, body: 'nope' })
    assert.equal(notJson.status, 400); assert.equal(notJson.json<J>().error, 'bad_payload')
    const bad = await sync({ me: me(C1, '王工'), data: { global: 'x' } })
    assert.equal(bad.status, 400); assert.equal(bad.json<J>().error, 'bad_payload')
    const noName = await sync(syncBody(me(C1, ''), [fb(C1 + '-1', '没署名')]))
    assert.equal(noName.status, 400, '署名必填（dw-prd 的规则）')
    const big = await httpRequest('POST', base + '/__anno/sync?page=%2Fproto.html', { headers: { 'content-type': 'application/json' }, body: '"' + 'x'.repeat(33 * 1024 * 1024) + '"' })
    assert.equal(big.status, 413)
    assert.equal(await disk(), before)
    assert.deepEqual((await readdir(root)).sort(), ['plain.html', 'proto.html'], '不留锁文件与临时文件')
  })

  test('旧版整页写回 POST save 回 410 protocol_replaced 且不写盘；wait 不支持；其他 /__anno/ 404', async () => {
    await start()
    const before = await disk()
    for (const url of ['/save', '/sub/save', '/save?v=abc']) {
      const r = await httpRequest('POST', base + url, { headers: { 'content-type': 'text/html' }, body: before.replace('订单导出', '被改了') })
      assert.equal(r.status, 410, url); assert.equal(r.json<J>().error, 'protocol_replaced')
    }
    assert.equal(await disk(), before)
    const w = await httpRequest('GET', base + '/__anno/wait')
    assert.equal(w.status, 404); assert.equal(w.json<J>().error, 'not_supported')
    assert.equal((await httpRequest('GET', base + '/__anno/other')).status, 404)
    assert.equal((await httpRequest('POST', base + '/__anno/status?page=%2Fproto.html', { body: '{}' })).status, 404)
  })

  test('来源网段外 403：写请求被拒且不落盘；回环只放行只读（门户探测）；网段判定覆盖 IPv4、映射地址与 IPv6', async () => {
    await start(['10.0.0.0/8'])
    const before = await disk()
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', 'x')]))).status, 403)
    assert.equal((await ask()).status, 403)
    assert.equal(await disk(), before)
    assert.equal((await httpRequest('HEAD', base + '/proto.html')).status, 200)
    assert.equal((await status()).writable, true, 'status 是只读请求')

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

  test('Origin 与 Host 不同源、Sec-Fetch-Site 跨站 403，同源或不带 Origin 放行', async () => {
    await start()
    const body = syncBody(me(C1, '王工'), [fb(C1 + '-1', 'o')])
    assert.equal((await sync(body, '/proto.html', { origin: 'http://evil.example' })).status, 403)
    assert.equal((await sync(body, '/proto.html', { 'sec-fetch-site': 'cross-site' })).status, 403)
    assert.equal((await ask('/proto.html', { origin: 'http://evil.example' })).status, 403)
    assert.equal((await sync(body, '/proto.html', { origin: base, 'sec-fetch-site': 'same-origin' })).status, 200)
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
    const out = await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', 'x')]), '/link.txt')
    assert.equal(out.status, 404, '同步目标同样走路径防护')
  })

  test('并发写回：各自的批注都在，编号不重复；目录里不留临时文件与锁', async () => {
    await start()
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => sync(syncBody(me(C1, '王工'), [fb(C1 + '-' + (i + 1), 'n' + i)]))))
    assert.ok(rs.every((r) => r.status === 200), rs.map((r) => r.status).join())
    const data = readData(await disk())
    assert.equal(data.global.length, 6)
    assert.equal(new Set(data.global.map((g: J) => g.mark)).size, 6)
    assert.deepEqual((await readdir(root)).sort(), ['proto.html'])
  })

  test('去抖：20 秒内连续写回只在最后一次后 20 秒上报一次，文字不含批注内容；无变化的同步不上报', async () => {
    await start()
    for (const [i, note] of ['机密批注一', '机密批注二', '机密批注三'].entries()) {
      assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-' + (i + 1), note)]))).status, 200)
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
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', '机密批注一')]))).json<J>().changed, false)
    await clock.advance(60_000)
    assert.equal(events.length, 1)
  })

  test('上报失败（5xx、429）稍后重试；被拒（410）不重试；被拒绝的写回不触发上报', async () => {
    await start()
    assert.equal((await sync({ me: me(C1, '王工'), data: { global: 'x' } })).status, 400)
    await clock.advance(30_000)
    assert.equal(events.length, 0)

    stubStatus = 503
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', 'a')]))).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 1)
    assert.equal(events.length, 1)
    stubStatus = 429
    await clock.advance(20_000)
    await eventsReach(events, 2)
    assert.equal(events.length, 2, '429 之后也重试')
    stubStatus = 202
    await clock.advance(20_000)
    await eventsReach(events, 3)
    assert.equal(events.length, 3)
    await clock.advance(120_000)
    assert.equal(events.length, 3)

    stubStatus = 410
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-2', 'b')]))).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 4)
    await clock.advance(120_000)
    assert.equal(events.length, 4)
  })

  test('让 AI 调整：立即上报（与写回同一去重键）并取消该页尚在去抖的写回事件；门户已合并时回 alreadyQueued；冷却内再点不上报；接管中 503；上报失败 502；没有代理接口 404', async () => {
    await start()
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', '机密')]))).status, 200)
    const r = await ask()
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json<J>().ok, true); assert.equal(r.json<J>().alreadyQueued, false)
    await eventsReach(events, 1)
    const askBody = { title: '让 AI 调整', text: '对方在原型 proto.html 上点了「让 AI 调整」：请用技能取批注、逐条处理并回复，处理完告诉对方刷新页面', dedupe_key: 'proto.html' }
    assert.deepEqual(events[0].body, askBody)
    await clock.advance(60_000)
    assert.equal(events.length, 1, '去抖中的写回事件已被这次上报取代')
    // 冷却内再点：不上报，回已在排队
    now += 5_000
    const again = await ask()
    assert.equal(again.status, 200); assert.equal(again.json<J>().alreadyQueued, true)
    assert.equal(events.length, 1, '冷却内不占门户的事件限额')
    // 点过之后一段时间内的写回事件用「让 AI 调整」标题、带上刷新提示（排队时同键的后到者覆盖先到者）
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-2', '补一条')]))).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 2)
    assert.deepEqual(events[1].body, { title: '让 AI 调整', text: '原型 proto.html 有新的页面写回（对方此前点过「让 AI 调整」）：请用技能取批注、逐条处理并回复，处理完告诉对方刷新页面；无新批注则无需动作', dedupe_key: 'proto.html' }, '窗口内的写回事件保留意图，不冒称又点了一次')
    now += 11 * 60_000
    assert.equal((await sync(syncBody(me(C1, '王工'), [fb(C1 + '-3', '再补一条')]))).status, 200)
    await clock.advance(20_000)
    await eventsReach(events, 3)
    assert.equal(events[2].body.title, '页面批注', '过了窗口回到写回文字')
    // 冷却过后：门户合并进已有事件时 alreadyQueued 为真
    stubMerged = true
    assert.equal((await ask()).json<J>().alreadyQueued, true)
    // 接管中（门户回 queued:false、未合并）：503，页面提示通知失败
    now += 11_000; stubMerged = false; stubQueued = false
    const paused = await ask()
    assert.equal(paused.status, 503); assert.equal(paused.json<J>().error, 'agent_paused')
    const n = events.length
    now += 2_000
    assert.equal((await ask()).status, 503, '接管中连点：冷却内不再上报，照样回 503')
    assert.equal(events.length, n)
    now += 11_000; stubQueued = true; stubStatus = 500
    const failed = await ask()
    assert.equal(failed.status, 502); assert.equal(failed.json<J>().error, 'notify_failed')
    await writeFile(path.join(root, 'plain.html'), '<p>x</p>')
    assert.equal((await ask('/plain.html')).status, 403)
    assert.equal((await ask('/nope.html')).status, 404)
    await svc!.close(); svc = null
    await start(['127.0.0.0/8'], { agentConfig: null })
    const off = await ask()
    assert.equal(off.status, 404); assert.equal(off.json<J>().error, 'ask_ai_disabled')
  })

  test('事件去重键：超过门户上限 80 字符时截断并接哈希，仍一页一键；Host 大小写不影响同源判定', async () => {
    const long = 'a/'.repeat(30) + '很长的中文页面名'.repeat(4) + '.html'
    const k = mod.eventKey(long)
    assert.equal(Array.from(k).length, 80)
    assert.notEqual(mod.eventKey(long.replace('.html', 'x.html')), k)
    assert.equal(mod.eventKey('sub/b.html'), 'sub/b.html')
    await start()
    const port = Number(new URL(base).port)
    const status = await new Promise<number>((resolve, reject) => {
      const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/__anno/sync?page=%2Fproto.html', headers: { host: 'LOCALHOST:' + port, origin: 'http://localhost:' + port, 'content-type': 'application/json' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      q.on('error', reject)
      q.end(JSON.stringify(syncBody(me(C1, '王工'), [fb(C1 + '-1', 'x')])))
    })
    assert.equal(status, 200, '大写的 Host 与小写的 Origin 同源')
  })

  test('关闭时把去抖中的事件立即上报', async () => {
    await start()
    await sync(syncBody(me(C1, '王工'), [fb(C1 + '-1', 'a')]))
    await svc?.close()
    svc = null
    assert.equal(events.length, 1)
  })
})

describe('serve.mjs 命令行', () => {
  test('参数缺失（含 --dw-prd）退出码 2；dw-prd 载不进以拒绝专用退出码退出；收到 SIGTERM 干净退出 0', async () => {
    const bad = spawn(process.execPath, [SERVE, '--root', '.'], { stdio: 'ignore' })
    assert.equal(await new Promise((r) => bad.on('exit', (c) => { r(c) })), 2)
    const noDw = spawn(process.execPath, [SERVE, '--root', '.', '--port', '1', '--allow-cidr', '127.0.0.0/8'], { stdio: 'ignore' })
    assert.equal(await new Promise((r) => noDw.on('exit', (c) => { r(c) })), 2)
    const t0 = await makeTmp('serve-dwprd')
    try {
      const badDw = spawn(process.execPath, [SERVE, '--root', t0.dir, '--port', '1', '--dw-prd', path.join(t0.dir, 'missing.mjs'), '--allow-cidr', '127.0.0.0/8'], { stdio: ['ignore', 'ignore', 'pipe'], cwd: t0.dir })
      let err = ''; badDw.stderr.on('data', (d: Buffer) => { err += d.toString() })
      assert.equal(await new Promise((r) => badDw.on('exit', (c) => { r(c) })), SERVE_REFUSED_EXIT)
      assert.match(err, /载入 dw-prd 失败/)
      // 指向工作目录（代理可写）里的副本：以宿主身份执行代理改得到的代码，同样拒绝
      await copyFile(DW_PRD, path.join(t0.dir, 'preview.mjs'))
      const inside = spawn(process.execPath, [SERVE, '--root', t0.dir, '--port', '1', '--dw-prd', path.join(t0.dir, 'preview.mjs'), '--allow-cidr', '127.0.0.0/8'], { stdio: ['ignore', 'ignore', 'pipe'], cwd: t0.dir })
      let err2 = ''; inside.stderr.on('data', (d: Buffer) => { err2 += d.toString() })
      assert.equal(await new Promise((r) => inside.on('exit', (c) => { r(c) })), SERVE_REFUSED_EXIT)
      assert.match(err2, /在工作目录之内/)
    } finally { await t0.cleanup() }

    const t = await makeTmp('serve-cli')
    try {
      await copyFile(PROTOTYPE, path.join(t.dir, 'proto.html'))
      const probe = net.createServer()
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
      const port = (probe.address() as net.AddressInfo).port
      await new Promise<void>((r) => { probe.close(() => { r() }) })
      const child = spawn(process.execPath, [SERVE, '--root', t.dir, '--port', String(port), '--host', '127.0.0.1', '--dw-prd', DW_PRD, '--allow-cidr', '127.0.0.0/8'], { stdio: ['ignore', 'pipe', 'pipe'], cwd: t.dir })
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
      const child = spawn(process.execPath, [SERVE, '--root', t.dir, '--port', String(port), '--host', '127.0.0.1', '--dw-prd', DW_PRD, '--allow-cidr', '127.0.0.0/8', '--agent-config', cfgFile], { stdio: ['ignore', 'pipe', 'pipe'], cwd: t.dir, env: { ...process.env, PREVIEW_ALIVE_CHECK_MS: '150' } })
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
      await copyFile(PROTOTYPE, path.join(root, 'proto.html'))
      await copyFile(PROTOTYPE, path.join(outside.dir, 'secret.html'))
      await symlink(outside.dir, path.join(t.dir, 'swapped'))
      const probe = net.createServer()
      await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r))
      const port = (probe.address() as net.AddressInfo).port
      await new Promise<void>((r) => { probe.close(() => { r() }) })
      const args = (rootDir: string): string[] => [SERVE, '--root', rootDir, '--port', String(port), '--host', '127.0.0.1', '--dw-prd', DW_PRD, '--allow-cidr', '127.0.0.0/8']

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
    assert.equal(cmd[cmd.indexOf('--dw-prd') + 1], '{skills_dir}/dw-prd/scripts/preview.mjs', '合并与写盘用代理同一份 dw-prd 的实现')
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
