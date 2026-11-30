import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createStubWorld, stubClientFacade } from '../helpers/stubFacades.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { httpRequest } from '../helpers/httpClient.js'
import { FDocument, type FElement } from '../e2e/fakeDom.js'
// @ts-expect-error 无构建的 ES module，没有类型声明
import * as chat from '../../web/chat/chat.mjs'

const WEB = join(import.meta.dirname, '../../web/chat')

/** 按 eng-spec §3.1 的路由形状把桩门面挂到真实端口；静态文件按 /l/<令牌>/chat 与 /l/<令牌>/chat/<文件> 提供。 */
async function startServer() {
  const link = sampleLink()
  const world = createStubWorld({ links: [link] })
  const facade = stubClientFacade(world)
  const sent: { name: string; body: Buffer }[] = []
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const m = /^\/l\/([^/]+)(\/.*)?$/.exec(url.pathname)
    const r = m ? await facade.resolve(m[1], '127.0.0.1') : null
    if (!m || !r || 'error' in r) { res.writeHead(r && 'error' in r ? r.error : 401).end('令牌无效'); return }
    const rest = m[2] ?? '/'
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const body = Buffer.concat(chunks)
    const json = (v: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(v)) }
    if (rest === '/chat') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(await readFile(join(WEB, 'index.html'))); return }
    const asset = /^\/chat\/(chat\.mjs|style\.css)$/.exec(rest)
    if (asset) { res.writeHead(200, { 'content-type': asset[1].endsWith('css') ? 'text/css' : 'text/javascript' }).end(await readFile(join(WEB, asset[1]))); return }
    const shared = /^\/shared\/(markdown\.mjs|markdown\.css)$/.exec(rest)
    if (shared) { res.writeHead(200, { 'content-type': shared[1].endsWith('css') ? 'text/css' : 'text/javascript' }).end(await readFile(join(WEB, '../shared', shared[1]))); return }
    if (rest === '/say') {
      const files = (url.searchParams.get('files') ?? '').split(',').filter(Boolean)
      json(await facade.say(r.link, body.toString('utf8'), files)); return
    }
    if (rest === '/wait') {
      const out = await facade.wait(r.link, Number(url.searchParams.get('after') ?? 0), 25000, new AbortController().signal)
      if (!out) { res.writeHead(204, { 'x-portal-state': 'idle' }).end(); return }
      json({ ...out, expires_at: new Date(0).toISOString() }); return
    }
    if (rest === '/messages') { json(await facade.messages(r.link, Number(url.searchParams.get('after') ?? 0), Number(url.searchParams.get('limit') ?? 100))); return }
    if (rest === '/upload') {
      sent.push({ name: url.searchParams.get('name') ?? '', body })
      json({ id: 'f_00000001', name: url.searchParams.get('name'), bytes: body.length }); return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}/l/${link.token}`
  return { world, base, sent, link, close: () => new Promise<void>((ok) => server.close(() => ok())) }
}

test('AC-040 页面：入口 HTML 引用同源相对的脚本与样式，且两者都能取到', async () => {
  const s = await startServer()
  try {
    const page = await httpRequest('GET', s.base + '/chat')
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'], /text\/html/)
    const refs = [...page.text.matchAll(/(?:src|href)="([^"]+)"/g)].map((x) => x[1])
    assert.ok(refs.length >= 2, '应引用脚本与样式')
    for (const ref of refs) {
      assert.ok(!/^(https?:)?\/\//.test(ref) && !ref.startsWith('/'), '必须是相对地址: ' + ref)
      const abs = new URL(ref, s.base + '/chat')
      assert.equal(abs.origin, new URL(s.base).origin)
      assert.equal((await httpRequest('GET', abs.href)).status, 200, ref)
    }
    assert.ok(refs.some((r) => r.endsWith('chat.mjs')) && refs.some((r) => r.endsWith('style.css')))
  } finally { await s.close() }
})

test('AC-040 基址：由页面路径去掉末尾 /chat 得到，不接受页面外传入', () => {
  assert.equal(chat.baseFromPath('/l/tok123/chat'), '/l/tok123')
  assert.equal(chat.baseFromPath('/l/tok123/chat/'), '/l/tok123')
})

test('AC-040 发文字：走 POST /say，纯文字请求体', async () => {
  const s = await startServer()
  try {
    const c = chat.createClient({ base: s.base })
    const r = await c.say('你好，这是一条消息', [])
    assert.equal(r.seq, 1)
    const stored = s.world.messages.get(s.link.id)!
    assert.equal(stored[0].text, '你好，这是一条消息'); assert.equal(stored[0].role, 'client')
  } finally { await s.close() }
})

test('AC-040 上传：PUT /upload，名字百分号编码，随后用文件编号发话', async () => {
  const s = await startServer()
  try {
    const c = chat.createClient({ base: s.base })
    const data = new Uint8Array([1, 2, 3, 4, 5])
    const up = await c.upload('需求 图片(1).png', data)
    assert.equal(up.id, 'f_00000001'); assert.equal(up.bytes, 5)
    assert.equal(s.sent[0].name, '需求 图片(1).png'); assert.deepEqual([...s.sent[0].body], [1, 2, 3, 4, 5])
    await c.say('见附件', [up.id])
    assert.deepEqual(s.world.messages.get(s.link.id)![0].file_ids, ['f_00000001'])
  } finally { await s.close() }
})

test('AC-040 收回复：wait 无新消息返回 null（204），有则返回消息与 last_seq', async () => {
  const s = await startServer()
  try {
    const c = chat.createClient({ base: s.base })
    assert.equal(await c.wait(0), null)
    await stubClientFacade(s.world).say(s.link, 'x', []) // 客户端自己的发话不回显
    assert.equal(await c.wait(0), null)
    s.world.messages.get(s.link.id)!.push({ seq: 2, ts: new Date(0).toISOString(), role: 'agent', kind: 'chat', text: '收到', file_ids: [], client_visible: true, takeover: false })
    const out = await c.wait(0)
    assert.equal(out.messages[0].text, '收到'); assert.equal(out.last_seq, 2)
    const hist = await c.messages(0, 50)
    assert.equal(hist.messages.length, 1)
  } finally { await s.close() }
})

test('AC-040 轮询循环：按 seq 去重推送给界面，stop 后不再请求', async () => {
  const s = await startServer()
  try {
    const got: string[] = []
    const c = chat.createClient({ base: s.base })
    const poller = chat.startPolling(c, { after: 0, onMessages: (ms: { text: string }[]) => got.push(...ms.map((m) => m.text)), onError: () => {}, retryMs: 5 })
    s.world.messages.set(s.link.id, [{ seq: 1, ts: new Date(0).toISOString(), role: 'agent', kind: 'chat', text: '第一条', file_ids: [], client_visible: true, takeover: false }])
    for (let i = 0; i < 200 && got.length < 1; i++) await new Promise((r) => setTimeout(r, 10))
    poller.stop()
    assert.deepEqual(got, ['第一条'])
    await new Promise((r) => setTimeout(r, 50)) // 让停止瞬间已发出的请求落地
    const n = s.world.calls.filter((x) => x === 'client.wait').length
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(s.world.calls.filter((x) => x === 'client.wait').length, n)
  } finally { await s.close() }
})

test('AC-040 错误：401/403/410 映射为固定文字且终止轮询，其它错误可重试', async () => {
  const s = await startServer()
  try {
    const bad = chat.createClient({ base: s.base.replace(s.link.token, 'wrong') })
    await assert.rejects(bad.say('x', []), (e: { status: number; fatal: boolean; message: string }) => e.status === 401 && e.fatal && e.message.length > 0)
    assert.equal(chat.describeError(410).fatal, true)
    assert.equal(chat.describeError(403).fatal, true)
    assert.equal(chat.describeError(413).fatal, false)
    assert.equal(chat.describeError(503).fatal, false)
  } finally { await s.close() }
})

test('AC-040 气泡：消息按 Markdown 渲染成元素，HTML 与危险链接不产生可执行内容，附件照常列出', () => {
  const doc = new FDocument()
  const files = [{ id: 'f_1', name: 'a.png', bytes: 2048 }]
  const el = chat.buildBubble(doc, 'agent', '## 结论\n- **一** 见 http://192.168.1.5:5301/a?b=1\n\n[坏](javascript:alert(1)) <script>alert(1)</script> <img src=x onerror=alert(1)>', files, () => '/f/a.png') as FElement
  assert.equal(el.className, 'msg agent')
  assert.ok(el.querySelector('.md h2'), '标题')
  assert.equal(el.querySelectorAll('.md li strong').length, 1)
  assert.deepEqual(el.querySelectorAll('.md a').map((a) => a.getAttribute('href')), ['http://192.168.1.5:5301/a?b=1'])
  assert.equal(el.querySelector('.md a')!.getAttribute('target'), '_blank')
  for (const tag of ['script', 'img', 'iframe']) assert.equal(el.querySelectorAll('.md ' + tag).length, 0, tag)
  assert.match(el.querySelector('.md')!.textContent, /<script>alert\(1\)<\/script>/)
  assert.match(el.querySelector('.md')!.textContent, /\[坏\]\(javascript:alert\(1\)\)/)
  assert.match(el.querySelector('.files a')!.textContent, /a\.png（2\.0 KB）/)
})

test('AC-040 对话页引用共用的渲染样式，脚本引入共用渲染模块', async () => {
  assert.match(await readFile(join(WEB, 'index.html'), 'utf8'), /href="shared\/markdown\.css"/)
  assert.match(await readFile(join(WEB, 'chat.mjs'), 'utf8'), /from '\.\.\/shared\/markdown\.mjs'/)
})

test('AC-040 同一组接口：整个收发过程只触发 client.* 门面方法', async () => {
  const s = await startServer()
  try {
    const c = chat.createClient({ base: s.base })
    await c.say('a', []); await c.upload('a.txt', new Uint8Array([1])); await c.wait(0); await c.messages(0, 10)
    assert.ok(s.world.calls.length > 0 && s.world.calls.every((x) => x.startsWith('client.')), s.world.calls.join())
  } finally { await s.close() }
})

test('AC-042 对话页源码不含场景名', async () => {
  for (const f of ['index.html', 'chat.mjs', 'style.css']) assert.ok(!/prd/i.test(await readFile(join(WEB, f), 'utf8')), f)
})
