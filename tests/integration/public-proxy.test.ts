import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request } from 'node:http'
import vm from 'node:vm'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cp, rm } from 'node:fs/promises'
import { createPortal } from '../../src/core/portal.js'
import { templateVars } from '../../src/core/vars.js'
import { renderTemplate } from '../../src/scenario/render.js'
import { T, withPublicPreview } from '../../src/guard/texts.js'
import { makeTmp } from '../helpers/tmpData.js'
import { agentCli, drive, http, makeEnv, newLink, PROTOTYPE, type Env, type NewLink } from '../helpers/portalEnv.js'

const FAST = { restartDelaysMs: [30], maxRestarts: 2, termTimeoutMs: 3000, readyTimeoutMs: 8000 }
const disk = async (e: Env, id: string) => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
const ready = (e: Env, l: NewLink) => drive(e, async () => (await disk(e, l.id)).status === 'active', { what: '链接就绪' })
const from = (ip: string) => ({ 'x-real-ip': ip })

/** 建链接、写原型并登记预览，返回链接与预览根地址。 */
async function withPreview(e: Env, opts: { self_test?: boolean } = {}): Promise<{ l: NewLink; key: string; root: string; registered: string }> {
  const l = await newLink(e, opts)
  await ready(e, l)
  await mkdir(join(l.root, 'preview'), { recursive: true })
  await writeFile(join(l.root, 'preview', 'index.html'), '<h1>原型首页</h1>')
  await copyFile(PROTOTYPE, join(l.root, 'preview', 'proto.html'))
  await mkdir(join(l.root, 'preview', 'sub'))
  await copyFile(PROTOTYPE, join(l.root, 'preview', 'sub', 'b.html'))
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

/** 从发出的页面里切出 anno.js 计算接口前缀与 page 参数的那段，按浏览器地址栏的路径真跑一遍。 */
function annoEndpoints(served: string, pathname: string): { base: string; page: string } {
  const code = /var PAGE = location\.pathname;[\s\S]*?var PAGE_REL = [^\n]*\n/.exec(served)
  assert.ok(code, '发出的页面里有 anno.js 的接口前缀计算')
  const meta = /<meta name="anno-base" content="([^"]*)">/.exec(served)?.[1] ?? null
  const document = { querySelector: (sel: string) => (sel === 'meta[name="anno-base"]' && meta !== null ? { getAttribute: () => meta } : null) }
  return JSON.parse(vm.runInNewContext(code[0] + 'JSON.stringify({ base: BASE, page: PAGE_REL })', { location: { pathname }, document }) as string) as { base: string; page: string }
}
const C1 = 'aaaaaaaa'
/** 带指定 Host 头的 GET（fetch 改不了 Host）。 */
function getWithHost(url: string, host: string, extra: Record<string, string> = {}): Promise<{ status: number; json: unknown }> {
  return new Promise((resolve, reject) => {
    const q = request(url, { method: 'GET', headers: { ...extra, host } }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (d: Buffer) => chunks.push(d))
      res.on('end', () => {
        let json: unknown = null
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode ?? 0, json })
      })
    })
    q.on('error', reject)
    q.end()
  })
}
const syncBody = (text: string, uid = C1 + '-1') => JSON.stringify({ schema: 'prd-annotations@2', layout: null, me: { client: C1, name: '王工', claim: false }, data: { items: [], global: [{ uid, text, at: '2026-12-09T01:00:00.000Z' }], replies: [], deleted: [] } })

test('preview_proxy 开启：预览地址、末尾斜杠、Referrer-Policy；子目录原型页经 /pv/ 按 anno-base 找到批注接口并写回，让 AI 调整到达门户', { timeout: 90_000 }, async () => {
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
    // 子目录页：发出的页面带 ../ 前缀，页面算出的接口前缀是 /pv/<密钥>/，page 参数不含前缀
    const pagePath = root + '/sub/b.html'
    const served = await http(e.client, 'GET', pagePath)
    assert.equal(served.status, 200)
    assert.match(served.text, /<meta name="anno-base" content="\.\.\/">/)
    assert.match(served.text, /data-anno-pos="/, '经转发的页面同样换上框架并打序号戳')
    const ep = annoEndpoints(served.text, pagePath)
    assert.deepEqual(ep, { base: root + '/', page: '/sub/b.html' })
    assert.deepEqual(annoEndpoints((await http(e.client, 'GET', root + '/proto.html')).text, root + '/proto.html'), { base: root + '/', page: '/proto.html' })
    const q = '?page=' + encodeURIComponent(ep.page)
    const st = await http(e.client, 'GET', ep.base + '__anno/status' + q + '&client=' + C1)
    assert.equal(st.status, 200, st.text)
    assert.equal(st.json.writable, true); assert.equal(st.json.canEditAll, false); assert.equal(st.json.askAi, true)
    const hdr = { 'content-type': 'application/json', origin: e.client }
    const synced = await http(e.client, 'POST', ep.base + '__anno/sync' + q, { headers: hdr, body: syncBody('经公网写回') })
    assert.equal(synced.status, 200, synced.text)
    assert.equal(synced.json.changed, true)
    assert.match(await readFile(join(l.root, 'preview', 'sub', 'b.html'), 'utf8'), /经公网写回/, '写回落在 page 参数指向的页面')
    assert.doesNotMatch(await readFile(join(l.root, 'preview', 'proto.html'), 'utf8'), /经公网写回/)
    assert.equal((await http(e.client, 'GET', ep.base + '__anno/status' + q)).json.version, synced.json.version, '版本透传')
    // 跨站写回仍被预览服务拒绝（Origin 与 Host 原样转发）；旧版整页写回 410
    assert.equal((await http(e.client, 'POST', ep.base + '__anno/sync' + q, { headers: { ...hdr, origin: 'https://evil.example' }, body: syncBody('x', C1 + '-2') })).status, 403)
    const legacy = await http(e.client, 'POST', root + '/sub/save', { headers: { 'content-type': 'text/html', origin: e.client }, body: '<!doctype html>' })
    assert.equal(legacy.status, 410); assert.equal(legacy.json.error, 'protocol_replaced')
    // 让 AI 调整：预览服务立即向门户上报，事件进该链接的队列
    const asked = await http(e.client, 'POST', ep.base + '__anno/ask' + q, { headers: hdr, body: JSON.stringify({ client: C1 }) })
    assert.equal(asked.status, 200, asked.text); assert.equal(asked.json.ok, true)
    await drive(e, async () => (await e.portal.core.stores.queue.read(l.id)).some((i) => i.text.includes('让 AI 调整')) || e.fake.received.some((r) => r.text.includes('让 AI 调整')), { what: '让 AI 调整到达门户', stepMs: 50 })
    // /l/ 的响应不带 Referer 出去
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).headers.get('referrer-policy'), 'no-referrer')
  } finally { await e.close() }
})

test('preview_public_base 配了独立主机：预览地址用它；/pv/ 只认预览主机与本机直连、/l/ 不认预览主机，各回 404；没配时不限制', { timeout: 90_000 }, async () => {
  const e = await makeEnv({ config: { preview_proxy: true, public_base: 'https://portal.example.test', preview_public_base: 'https://pv.example.test/' }, portal: { hosted: FAST } })
  try {
    const { l, root, registered } = await withPreview(e)
    assert.equal(registered, 'https://pv.example.test' + root + '/', 'register 返回预览主机上的地址')
    assert.equal((await e.api('GET', '/links/' + l.id)).json.artifacts[0].url, 'https://pv.example.test' + root + '/')
    const loopHost = new URL(e.client).host // 测试环境的客户端口在回环上，用它即本机直连
    const get = (p: string, host: string) => getWithHost(e.client + p, host)
    assert.equal((await get(root + '/', 'pv.example.test')).status, 200, '预览主机上的 /pv/')
    assert.equal((await get(root + '/', 'PV.example.test:443')).status, 200, 'Host 大小写与 443 端口不计')
    assert.equal((await get(root + '/', loopHost)).status, 200, '本机直连（回环 Host + 回环对端）')
    const wrong = await get(root + '/', 'portal.example.test')
    assert.equal(wrong.status, 404); assert.deepEqual(wrong.json, { error: 'not_found' })
    assert.equal((await get(root + '/', 'evil.example')).status, 404)
    assert.equal((await get(root + '/', 'localhost.example.test')).status, 404, '只认回环名本身')
    // Host 不符的 404 在密钥与令牌解析之前，不计入失败计数：连发 25 次后门户主机上的不存在令牌仍是 401
    for (let i = 0; i < 25; i++) assert.equal((await get('/pv/nokey' + i + '/', 'portal.example.test')).status, 404)
    assert.equal((await get('/l/NOPE', 'portal.example.test')).status, 401)
    const chat = await get(l.base + '/messages', 'pv.example.test')
    assert.equal(chat.status, 404, '预览主机上的 /l/'); assert.deepEqual(chat.json, { error: 'not_found' })
    assert.equal((await get(l.base + '/messages', 'portal.example.test')).status, 200, '门户主机上的 /l/')
    // 重载去掉 preview_public_base：不再按 Host 限制，地址回到 public_base
    const path = join(e.tmp.dir, 'config.json')
    const cur = JSON.parse(await readFile(path, 'utf8')); delete cur.preview_public_base
    await writeFile(path, JSON.stringify(cur))
    assert.equal((await e.portal.reload()).ok, true)
    assert.equal((await get(root + '/', 'portal.example.test')).status, 200)
    assert.equal((await get(l.base + '/messages', 'pv.example.test')).status, 200)
    assert.equal((await e.api('GET', '/links/' + l.id)).json.artifacts[0].url, 'https://portal.example.test' + root + '/')
  } finally { await e.close() }
})

test('预览有独立主机时自测链接的预览：本机直连（回环 Host）可开；经受信代理的回环 Host 仍 404', { timeout: 90_000 }, async () => {
  const e = await makeEnv({ config: { preview_proxy: true, preview_public_base: 'https://pv.example.test/', trusted_proxies: ['127.0.0.1'], allow_unconfined: true }, portal: { hosted: FAST } })
  try {
    const { root } = await withPreview(e, { self_test: true })
    const port = new URL(e.client).port
    const get = (host: string, extra: Record<string, string> = {}) => getWithHost(e.client + root + '/', host, extra)
    for (const host of ['127.0.0.1:' + port, 'localhost:' + port, 'LOCALHOST', '[::1]:' + port]) assert.equal((await get(host)).status, 200, host)
    // 经受信代理：X-Real-IP 写成本机也不算本机直连，Host 判定先回 404（不到自测链接的 403）
    for (const ip of ['127.0.0.1', '203.0.113.5']) {
      const r = await get('localhost:' + port, from(ip))
      assert.equal(r.status, 404, ip); assert.deepEqual(r.json, { error: 'not_found' })
    }
    assert.equal((await get('localhost', { 'x-forwarded-for': '203.0.113.5' })).status, 404, '只带 X-Forwarded-For 也算经代理')
    // 预览主机上自测链接的规则不变：经代理 403（T11）
    assert.equal((await get('pv.example.test', from('127.0.0.1'))).status, 403)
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
    assert.equal((await http(e.client, 'POST', root + '/__anno/sync?page=%2Fproto.html', { body: big })).status, 413)
    const chunked = await new Promise<number>((resolve, reject) => {
      const q = request(e.client + root + '/__anno/sync?page=%2Fproto.html', { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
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
    // 同源、在本预览下的 Referer 也不转：预览服务用不到它
    await http(e.client, 'GET', '/pv/' + key + '/a.css', { headers: { referer: e.client + '/pv/' + key + '/sub/page.html' } })
    assert.equal(seen.headers?.referer, undefined)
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
