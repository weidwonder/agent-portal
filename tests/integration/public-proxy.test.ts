import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cp, rm } from 'node:fs/promises'
import { createPortal } from '../../src/core/portal.js'
import { templateVars } from '../../src/core/vars.js'
import { renderTemplate } from '../../src/scenario/render.js'
import { T, withPublicPreview } from '../../src/guard/texts.js'
import { makeTmp } from '../helpers/tmpData.js'
import { agentCli, drive, http, makeEnv, newLink, type Env, type NewLink } from '../helpers/portalEnv.js'

const FAST = { restartDelaysMs: [30], maxRestarts: 2, termTimeoutMs: 3000, readyTimeoutMs: 8000 }
const PROTO = join(import.meta.dirname, '..', 'fixtures', 'dw-prd', 'proto.html')
const disk = async (e: Env, id: string) => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
const ready = (e: Env, l: NewLink) => drive(e, async () => (await disk(e, l.id)).status === 'active', { what: '链接就绪' })
const from = (ip: string) => ({ 'x-real-ip': ip })

/** 建链接、写原型并登记预览，返回链接与预览根地址。 */
async function withPreview(e: Env): Promise<{ l: NewLink; key: string; root: string; registered: string }> {
  const l = await newLink(e)
  await ready(e, l)
  await mkdir(join(l.root, 'preview'), { recursive: true })
  await writeFile(join(l.root, 'preview', 'index.html'), '<h1>原型首页</h1>')
  await copyFile(PROTO, join(l.root, 'preview', 'proto.html'))
  const r = await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '说明'])
  assert.equal(r.code, 0, r.stderr)
  const key: string = (await disk(e, l.id)).preview_key
  return { l, key, root: '/pv/' + key, registered: r.stdout.trim() }
}

test('受信反向代理：来源 IP 取 X-Real-IP；非法头取对端；IP 锁与失败限流按真实来源', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ config: { trusted_proxies: ['127.0.0.1'] } })
  try {
    const l = await newLink(e)
    await ready(e, l)
    assert.equal((await http(e.client, 'POST', l.base + '/hello', { headers: from('203.0.113.5'), body: 'host=pc' })).status, 204)
    assert.equal((await disk(e, l.id)).client.ip, '203.0.113.5')
    assert.equal((await http(e.client, 'POST', l.base + '/hello', { headers: from('not-an-ip'), body: 'host=pc' })).status, 204)
    assert.equal((await http(e.client, 'POST', l.base + '/hello', { body: 'host=pc' })).status, 204)
    assert.deepEqual((await disk(e, l.id)).client.ips_seen, ['203.0.113.5', '127.0.0.1'], '非法与缺失的 X-Real-IP 都记成对端')
    assert.equal((await e.api('POST', '/links/' + l.id + '/ip-lock', { locked: true })).status, 200)
    assert.equal((await http(e.client, 'GET', l.base + '/messages', { headers: from('203.0.113.5') })).status, 200)
    const other = await http(e.client, 'GET', l.base + '/messages', { headers: from('203.0.113.9') })
    assert.equal(other.status, 403); assert.equal(other.text, T.T02)
    // 不存在的令牌按真实来源计数：同一来源第 21 次 429，另一来源不受影响
    for (let i = 0; i < 20; i++) assert.equal((await http(e.client, 'GET', '/l/NOPE' + i, { headers: from('198.51.100.1') })).status, 401)
    assert.equal((await http(e.client, 'GET', '/l/NOPE', { headers: from('198.51.100.1') })).status, 429)
    assert.equal((await http(e.client, 'GET', '/l/NOPE', { headers: from('198.51.100.2') })).status, 401)
  } finally { await e.close() }
})

test('不在受信名单里的对端：转发头一律忽略（缺省名单为空）', { timeout: 60_000 }, async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    await ready(e, l)
    assert.equal((await http(e.client, 'POST', l.base + '/hello', { headers: from('203.0.113.5'), body: 'host=pc' })).status, 204)
    assert.deepEqual((await disk(e, l.id)).client.ips_seen, ['127.0.0.1'])
    for (let i = 0; i < 20; i++) await http(e.client, 'GET', '/l/NOPE' + i, { headers: from('198.51.100.' + i) })
    assert.equal((await http(e.client, 'GET', '/l/NOPE', { headers: from('198.51.100.99') })).status, 429, '换头不换对端，限流照样命中')
  } finally { await e.close() }
})

test('自测链接经受信代理仍 403：转发头存在即拒绝，X-Real-IP 写成本机也一样', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ config: { trusted_proxies: ['127.0.0.1'], allow_unconfined: true } })
  try {
    const l = await newLink(e, { self_test: true })
    await ready(e, l)
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 200, '本机直连可用')
    for (const ip of ['127.0.0.1', '203.0.113.5']) {
      const r = await http(e.client, 'GET', l.base + '/messages', { headers: from(ip) })
      assert.equal(r.status, 403, ip); assert.equal(r.text, T.T11)
    }
  } finally { await e.close() }
})

test('preview_proxy 开启：预览地址、GET/HEAD/POST save 转发、末尾斜杠、Referrer-Policy', { timeout: 90_000 }, async () => {
  const e = await makeEnv({ config: { preview_proxy: true, trusted_proxies: ['127.0.0.1'] }, portal: { hosted: FAST } })
  try {
    const { l, key, root, registered } = await withPreview(e)
    assert.match(key, /^[A-Za-z0-9_-]{32}$/)
    assert.equal(registered, e.client + root + '/', 'register 返回 /pv/ 地址')
    const detail = (await e.api('GET', '/links/' + l.id)).json
    assert.equal(detail.artifacts[0].url, e.client + root + '/', '管理台详情同一地址')
    assert.equal(detail.preview_via_portal, true, '管理台据此写可见范围')
    // 预览根：带斜杠转发，不带斜杠 302 到带斜杠
    const home = await http(e.client, 'GET', root + '/')
    assert.equal(home.status, 200); assert.match(home.text, /原型首页/)
    assert.equal(home.headers.get('referrer-policy'), 'same-origin')
    const bare = await http(e.client, 'GET', root + '?a=1')
    assert.equal(bare.status, 302); assert.equal(bare.headers.get('location'), './' + key + '/?a=1')
    assert.equal((await http(e.client, 'HEAD', root)).status, 302)
    // HEAD 取版本，POST save 带 If-Match（Referer 指向本页），版本透传
    const head = await http(e.client, 'HEAD', root + '/proto.html')
    assert.equal(head.status, 200)
    const v = head.headers.get('x-proto-version'); assert.match(v ?? '', /^[0-9a-f]{16}$/)
    const html = (await readFile(PROTO, 'utf8')).replace('"global":[]', '"global":[{"id":"g1","text":"改一下"}]')
    const hdr = { 'content-type': 'text/html; charset=utf-8', origin: e.client, referer: e.client + root + '/proto.html' }
    const stale = await http(e.client, 'POST', root + '/save', { headers: { ...hdr, 'if-match': '0000000000000000' }, body: html })
    assert.equal(stale.status, 409); assert.equal(stale.json.error, 'stale')
    const saved = await http(e.client, 'POST', root + '/save', { headers: { ...hdr, 'if-match': v! }, body: html })
    assert.equal(saved.status, 200, saved.text)
    assert.match(await readFile(join(l.root, 'preview', 'proto.html'), 'utf8'), /改一下/, '写回落在 Referer 指向的页面')
    // 页面关闭时 sendBeacon：save?v=<版本>，没有 If-Match
    const v2 = saved.json.version as string
    const beacon = await http(e.client, 'POST', root + '/save?v=' + v2, { headers: hdr, body: html.replace('改一下', '再改') })
    assert.equal(beacon.status, 200, beacon.text)
    // 跨站写回仍被预览服务拒绝（Origin 与 Host 原样转发）
    assert.equal((await http(e.client, 'POST', root + '/save', { headers: { ...hdr, origin: 'https://evil.example', 'if-match': beacon.json.version }, body: html })).status, 403)
    // /l/ 的响应不带 Referer 出去
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).headers.get('referrer-policy'), 'no-referrer')
  } finally { await e.close() }
})

test('preview_proxy 开启：密钥不存在 404 并计入失败限流，410、IP 锁 403、预览服务不可达 502、请求体超限 413', { timeout: 90_000 }, async () => {
  const e = await makeEnv({ config: { preview_proxy: true, trusted_proxies: ['127.0.0.1'] }, portal: { hosted: FAST } })
  try {
    const { l, root } = await withPreview(e)
    for (let i = 0; i < 20; i++) {
      const r = await http(e.client, 'GET', '/pv/nokey' + i + '/', { headers: from('198.51.100.1') })
      assert.equal(r.status, 404); assert.deepEqual(r.json, { error: 'not_found' })
    }
    assert.equal((await http(e.client, 'GET', '/l/NOPE', { headers: from('198.51.100.1') })).status, 429, '与令牌共用同一失败计数')
    assert.equal((await http(e.client, 'GET', '/pv/nokey/', { headers: from('198.51.100.1') })).status, 429)
    assert.equal((await http(e.client, 'GET', root + '/', { headers: from('198.51.100.1') })).status, 200, '有效密钥不受限流影响')
    // 请求体超限：声明长度超限直接 413；分块发送超限同样 413
    const big = Buffer.alloc(32 * 1024 * 1024 + 1, 0x61)
    assert.equal((await http(e.client, 'POST', root + '/save', { body: big })).status, 413)
    const chunked = await new Promise<number>((resolve, reject) => {
      const q = request(e.client + root + '/save', { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      q.on('error', reject)
      const part = Buffer.alloc(1024 * 1024, 0x61)
      let n = 0
      const pump = (): void => { while (n < 34) { n++; if (!q.write(part)) { q.once('drain', pump); return } } q.end() }
      pump()
    })
    assert.equal(chunked, 413)
    // IP 锁：锁到 203.0.113.5 后其他来源 403
    assert.equal((await http(e.client, 'POST', l.base + '/hello', { headers: from('203.0.113.5'), body: 'host=pc' })).status, 204)
    assert.equal((await e.api('POST', '/links/' + l.id + '/ip-lock', { locked: true })).status, 200)
    assert.equal((await http(e.client, 'GET', root + '/', { headers: from('203.0.113.5') })).status, 200)
    const locked = await http(e.client, 'GET', root + '/', { headers: from('203.0.113.6') })
    assert.equal(locked.status, 403); assert.equal(locked.text, T.T02)
    assert.equal((await e.api('POST', '/links/' + l.id + '/ip-lock', { locked: false })).status, 200)
    // 预览服务停了：502
    await e.portal.core.hosted.stop(l.id)
    const down = await http(e.client, 'GET', root + '/')
    assert.equal(down.status, 502); assert.deepEqual(down.json, { error: 'preview_unreachable' })
    // 收回：410
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    const gone = await http(e.client, 'GET', root + '/')
    assert.equal(gone.status, 410); assert.equal(gone.text, T.T03)
  } finally { await e.close() }
})

test('preview_proxy 开启：端口池不必装进防火墙，派发不带入站放行；老链接启动时补上预览密钥', { timeout: 90_000 }, async () => {
  const e = await makeEnv({ noAnchor: true, config: { preview_proxy: true } })
  try {
    assert.equal(e.portal.core.portPool().ready, true)
    assert.doesNotMatch(await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8').catch(() => ''), /port_pool_missing/)
    const l = await newLink(e)
    await ready(e, l)
    e.fake.reply('好')
    await http(e.client, 'POST', l.base + '/say', { body: '你好' })
    await drive(e, async () => e.fake.received.some((r) => r.kind === 'start'), { what: '起会话' })
    const start = e.fake.received.find((r) => r.kind === 'start')
    assert.deepEqual(start?.spec?.allow_inbound, [])
    // 代理的通用说明接上公网预览一节（在「产物与预览」之后）
    const core = e.portal.core
    const vars = templateVars(core, (await core.stores.links.get(l.id))!, core.scenarios().get('prd')!)
    const pre = withPublicPreview(renderTemplate(core.coreTexts.preamble, vars), renderTemplate(core.coreTexts.publicPreview, vars))
    assert.ok(start?.text.startsWith(pre), '任务书以接上公网预览一节的通用说明开头')
    assert.match(start!.text, /## 产物与预览[\s\S]*## 公网预览[\s\S]*register --path/)
    assert.ok(start!.text.includes('端口号 `' + l.port + '`'), '公网预览一节里的端口变量已渲染')
    assert.ok(!pre.includes((await disk(e, l.id)).preview_key), '通用说明（含公网预览一节）不含预览密钥')
    // 老链接（没有 preview_key）：门户重启时补上并持久化
    await e.portal.stop()
    const rec = await disk(e, l.id); delete rec.preview_key
    await writeFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), JSON.stringify(rec))
    const p2 = await createPortal({ config: e.cfg, clock: e.clock, fakeRunner: e.fake, exec: async () => ({ stdout: 'usage', stderr: '', exitCode: 0 }), scenariosDir: join(e.tmp.dir, 'scenarios') })
    try {
      await p2.start()
      const key = (await disk(e, l.id)).preview_key
      assert.match(key, /^[A-Za-z0-9_-]{32}$/)
      assert.equal((await p2.core.stores.links.findByPreviewKey(key))?.id, l.id)
    } finally { await p2.stop() }
  } finally { await e.close() }
})

test('preview_proxy 开启：转发的请求头与响应头过滤、路径与查询串原样、Host 原样；自测链接经代理 403', { timeout: 90_000 }, async () => {
  const e = await makeEnv({ config: { preview_proxy: true, trusted_proxies: ['127.0.0.1'], allow_unconfined: true } })
  const seen: { url?: string; headers?: Record<string, unknown> } = {}
  let echo: ReturnType<typeof createServer> | undefined
  try {
    const l = await newLink(e)
    await ready(e, l)
    const key: string = (await disk(e, l.id)).preview_key
    // 代替预览服务：记下收到的请求，回一组该被过滤与该被保留的响应头
    echo = createServer((q, s) => {
      seen.url = q.url; seen.headers = q.headers
      s.setHeader('set-cookie', 'a=1'); s.setHeader('service-worker-allowed', '/'); s.setHeader('clear-site-data', '"*"')
      s.setHeader('x-proto-version', 'abc'); s.setHeader('referrer-policy', 'unsafe-url')
      s.end('ok')
    })
    await new Promise<void>((r) => echo!.listen(l.port, '127.0.0.1', r))
    const r = await http(e.client, 'GET', '/pv/' + key + '/sub/page.html?x=1&y=%E4%B8%AD', { headers: {
      cookie: 'c=1', authorization: 'Bearer t', 'x-forwarded-port': '443', 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '203.0.113.5', forwarded: 'for=1.2.3.4',
      referer: e.client + '/l/' + l.token + '/chat', 'x-keep': 'yes',
    } })
    assert.equal(r.status, 200); assert.equal(r.text, 'ok')
    assert.equal(seen.url, '/sub/page.html?x=1&y=%E4%B8%AD')
    for (const h of ['cookie', 'authorization', 'x-forwarded-port', 'x-forwarded-for', 'x-real-ip', 'forwarded', 'referer']) assert.equal(seen.headers?.[h], undefined, h)
    assert.equal(seen.headers?.['x-keep'], 'yes')
    assert.equal(seen.headers?.host, new URL(e.client).host, 'Host 原样')
    for (const h of ['set-cookie', 'service-worker-allowed', 'clear-site-data']) assert.equal(r.headers.get(h), null, h)
    assert.equal(r.headers.get('x-proto-version'), 'abc')
    assert.equal(r.headers.get('referrer-policy'), 'same-origin', '门户的策略盖过预览服务的')
    // 同源且在本预览下的 Referer 去掉前缀后转
    await http(e.client, 'GET', '/pv/' + key + '/a.css', { headers: { referer: e.client + '/pv/' + key + '/sub/page.html' } })
    assert.equal(seen.headers?.referer, e.client + '/sub/page.html')
    // 自测链接：本机直连可看，经代理（带转发头）403 T11
    const st = await newLink(e, { self_test: true })
    await ready(e, st)
    const stKey: string = (await disk(e, st.id)).preview_key
    const via = await http(e.client, 'GET', '/pv/' + stKey + '/', { headers: from('127.0.0.1') })
    assert.equal(via.status, 403); assert.equal(via.text, T.T11)
  } finally { await new Promise<void>((r) => { if (echo) echo.close(() => { r() }); else r() }); await e.close() }
})

test('trusted_proxies 重载即生效：加入名单后同一对端的 X-Real-IP 被采用', { timeout: 60_000 }, async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    await ready(e, l)
    const path = join(e.tmp.dir, 'config.json')
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), trusted_proxies: ['127.0.0.0/8'] }))
    assert.equal((await e.portal.reload()).ok, true)
    assert.equal((await http(e.client, 'POST', l.base + '/hello', { headers: from('203.0.113.5'), body: 'host=pc' })).status, 204)
    assert.deepEqual((await disk(e, l.id)).client.ips_seen, ['203.0.113.5'])
  } finally { await e.close() }
})

test('preview_proxy 关闭（缺省）：没有 /pv/ 路由，预览地址仍是端口地址，/l/ 不加 Referrer-Policy', { timeout: 90_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: FAST } })
  try {
    const { l, key, registered } = await withPreview(e)
    assert.match(key, /^[A-Za-z0-9_-]{32}$/, '新链接照样生成预览密钥')
    assert.equal(registered, 'http://127.0.0.1:' + l.port + '/')
    const det = (await e.api('GET', '/links/' + l.id)).json
    assert.equal(det.artifacts[0].url, 'http://127.0.0.1:' + l.port + '/')
    assert.equal(det.preview_via_portal, undefined)
    const r = await http(e.client, 'GET', '/pv/' + key + '/')
    assert.equal(r.status, 404); assert.deepEqual(r.json, { error: 'not_found' })
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).headers.get('referrer-policy'), null)
    // 代理的通用说明与现状逐字一致：没有公网预览一节
    e.fake.reply('好')
    await http(e.client, 'POST', l.base + '/say', { body: '你好' })
    await drive(e, async () => e.fake.received.some((r) => r.kind === 'start'), { what: '起会话' })
    const start = e.fake.received.find((r) => r.kind === 'start')!
    const core = e.portal.core
    const vars = templateVars(core, (await core.stores.links.get(l.id))!, core.scenarios().get('prd')!)
    assert.ok(start.text.startsWith(renderTemplate(core.coreTexts.preamble, vars) + '\n\n'), '通用说明原样在前')
    assert.ok(!start.text.includes('## 公网预览'))
  } finally { await e.close() }
})

test('核心文本缺 preamble-public-preview.md：门户拒绝启动', async () => {
  const t = await makeTmp('core-text-missing')
  try {
    const dir = join(t.dir, 'core-text')
    await cp(join(import.meta.dirname, '..', '..', 'core-text'), dir, { recursive: true })
    await rm(join(dir, 'preamble-public-preview.md'))
    const e = await makeEnv({ noLogin: true })
    try {
      await assert.rejects(createPortal({ config: { ...e.cfg, preview_proxy: true }, clock: e.clock, fakeRunner: e.fake, coreTextDir: dir, scenariosDir: join(e.tmp.dir, 'scenarios') }), /preamble-public-preview\.md/)
    } finally { await e.close() }
  } finally { await t.cleanup() }
})
