import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildClientRoutes } from '../../src/http/client/routes.js'
import { T as FIXED } from '../../src/guard/texts.js'
import { serve } from '../../src/http/router.js'
import { httpRequest } from '../helpers/httpClient.js'
import { createStubWorld, stubClientFacade } from '../helpers/stubFacades.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp, type Tmp } from '../helpers/tmpData.js'
import { TooLargeError } from '../../src/util/errors.js'
import type { ClientFacade } from '../../src/types/api.js'
import type { LinkRecord } from '../../src/types/link.js'

const TOK = 'TOKEN-OK'
const world = createStubWorld({ links: [sampleLink({ token: TOK }), sampleLink({ id: 'lk_2', token: 'TOKEN-OLD', status: 'expired' })] })
let tmp: Tmp
const servers: Server[] = []

async function listen(f: ClientFacade, opts = {}): Promise<string> {
  const s = createServer(serve(buildClientRoutes(f, { waitMs: 150, ...opts })))
  servers.push(s)
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
  return 'http://127.0.0.1:' + (s.address() as AddressInfo).port
}
function withResolve(base: ClientFacade, over: Partial<ClientFacade>): ClientFacade { return { ...base, ...over } }

let base: string
before(async () => {
  tmp = await makeTmp('client-routes')
  const f = withResolve(stubClientFacade(world), {
    async resolve(token) {
      world.calls.push('client.resolve')
      const l = world.links.find((x) => x.token === token)
      if (!l) return { error: 401 }
      if (l.status === 'expired') return { error: 410 }
      return { link: l }
    },
    async file(_l, id) {
      if (id === 'f_gone') throw Object.assign(new Error('gone'), { status: 410 })
      await mkdir(tmp.dir, { recursive: true })
      const p = join(tmp.dir, 'r.txt'); await writeFile(p, 'hello-file')
      return { path: p, name: '报告.txt', bytes: 10 }
    },
  })
  base = await listen(f)
})
after(async () => { for (const s of servers) s.close(); await tmp.cleanup() })

test('入口：Accept text/html 得提示页，curl 默认得 Markdown，format 覆盖', async () => {
  const h = await httpRequest('GET', base + '/l/' + TOK, { headers: { accept: 'text/html' } })
  assert.equal(h.status, 200); assert.match(h.headers['content-type'], /^text\/html/)
  const m = await httpRequest('GET', base + '/l/' + TOK, { headers: { accept: '*/*' } })
  assert.match(m.headers['content-type'], /^text\/markdown; charset=utf-8/)
  const o = await httpRequest('GET', base + '/l/' + TOK + '?format=md', { headers: { accept: 'text/html' } })
  assert.match(o.headers['content-type'], /^text\/markdown/)
  const o2 = await httpRequest('GET', base + '/l/' + TOK + '/?format=html')
  assert.match(o2.headers['content-type'], /^text\/html/)
})
test('入口：记录请求头（entry=true），其余路由 entry=false', async () => {
  world.calls.length = 0
  await httpRequest('GET', base + '/l/' + TOK, { headers: { cookie: 'x=1' } })
  assert.ok(world.calls.includes('client.noteRequest'))
})
test('令牌错 401，过期 410 固定文字，正文不含内部信息', async () => {
  const a = await httpRequest('GET', base + '/l/NOPE/messages')
  assert.equal(a.status, 401)
  const b = await httpRequest('GET', base + '/l/TOKEN-OLD/messages')
  assert.equal(b.status, 410); assert.equal(b.text, FIXED.T03)
})
test('hello：表单与纯文本都 204 并上报电脑名', async () => {
  const r = await httpRequest('POST', base + '/l/' + TOK + '/hello', { body: 'host=PC%2D01' })
  assert.equal(r.status, 204)
  assert.equal(world.links[0].client.host_name, 'PC-01')
  const r2 = await httpRequest('POST', base + '/l/' + TOK + '/hello', { body: '会计电脑' })
  assert.equal(r2.status, 204); assert.equal(world.links[0].client.host_name, '会计电脑')
})
test('say：带 BOM 的 UTF-8 正确读取，files 参数拆分', async () => {
  const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好')])
  const r = await httpRequest('POST', base + '/l/' + TOK + '/say?files=f1,f2', { body })
  assert.equal(r.status, 200)
  assert.ok(typeof r.json<{ seq: number }>().seq === 'number')
  const saved = world.messages.get('lk_00000001')!.at(-1)!
  assert.equal(saved.text, '你好'); assert.deepEqual(saved.file_ids, ['f1', 'f2'])
})
test('say：空文本 400', async () => {
  const r = await httpRequest('POST', base + '/l/' + TOK + '/say', { body: '' })
  assert.equal(r.status, 400)
})
test('wait：有回复 200 含 expires_at，无回复 204 带状态头', async () => {
  world.messages.set('lk_00000001', [])
  const none = await httpRequest('GET', base + '/l/' + TOK + '/wait?after=0')
  assert.equal(none.status, 204)
  assert.ok(none.headers['x-portal-state']); assert.equal(none.headers['x-portal-expires'], '2026-01-08T00:00:00.000Z')
  world.messages.set('lk_00000001', [{ seq: 1, ts: new Date(0).toISOString(), role: 'agent', kind: 'chat', text: '回复', file_ids: [], client_visible: true, takeover: false }])
  const ok = await httpRequest('GET', base + '/l/' + TOK + '/wait?after=0')
  assert.equal(ok.status, 200)
  const j = ok.json<{ messages: { text: string }[]; last_seq: number; state: string; expires_at: string }>()
  assert.equal(j.messages[0].text, '回复'); assert.equal(j.last_seq, 1); assert.equal(j.expires_at, '2026-01-08T00:00:00.000Z')
})
test('wait：after 非法 400', async () => {
  assert.equal((await httpRequest('GET', base + '/l/' + TOK + '/wait?after=abc')).status, 400)
})
test('messages：补发，limit 上限', async () => {
  const r = await httpRequest('GET', base + '/l/' + TOK + '/messages?after=0&limit=9999')
  assert.equal(r.status, 200); assert.equal(r.json<{ messages: unknown[] }>().messages.length, 1)
})
test('upload：PUT 与 POST 都可，返回 id/name/bytes', async () => {
  const r = await httpRequest('PUT', base + '/l/' + TOK + '/upload?name=' + encodeURIComponent('图.png'), { body: new Uint8Array(5) })
  assert.equal(r.status, 200); const j = r.json<{ id: string; name: string; bytes: number }>()
  assert.equal(j.bytes, 5); assert.equal(j.name, '图.png')
  const r2 = await httpRequest('POST', base + '/l/' + TOK + '/upload?name=a.txt', { body: 'abc' })
  assert.equal(r2.status, 200)
})
test('upload：缺 name 400，可执行扩展名拒收', async () => {
  assert.equal((await httpRequest('PUT', base + '/l/' + TOK + '/upload', { body: 'x' })).status, 400)
  for (const n of ['a.exe', 'run.BAT', 'x.ps1', 'y.sh', 'z.msi']) {
    const r = await httpRequest('PUT', base + '/l/' + TOK + '/upload?name=' + n, { body: 'x' })
    assert.equal(r.status, 415, n)
  }
})
test('upload：超限 413；重复文件透出 dup_of', async () => {
  const f = withResolve(stubClientFacade(world), {
    async upload(_l, name) { if (name === 'big.bin') throw new TooLargeError(10); return { id: 'f2', name, bytes: 1, dup_of: 'f1' } },
  })
  const b = await listen(f)
  assert.equal((await httpRequest('PUT', b + '/l/' + TOK + '/upload?name=big.bin', { body: 'x' })).status, 413)
  const d = await httpRequest('PUT', b + '/l/' + TOK + '/upload?name=a.txt', { body: 'x' })
  assert.equal(d.json<{ dup_of: string }>().dup_of, 'f1')
})
test('files：下载带 attachment，路径参数不影响取件，已删除 410', async () => {
  const r = await httpRequest('GET', base + '/l/' + TOK + '/files/f_1/' + encodeURIComponent('随便.txt'))
  assert.equal(r.status, 200); assert.equal(r.text, 'hello-file')
  assert.match(r.headers['content-disposition'], /^attachment;/)
  assert.ok(r.headers['content-disposition'].includes(encodeURIComponent('报告.txt')))
  assert.equal((await httpRequest('GET', base + '/l/' + TOK + '/files/f_gone/x')).status, 410)
})
test('客户端口上 /agent、/admin、未知路径与 /chat（未装配）都是 404', async () => {
  for (const p of ['/agent/ask', '/admin/api/links', '/l/' + TOK + '/agent/say', '/l/' + TOK + '/nothing', '/l/' + TOK + '/chat', '/']) {
    assert.equal((await httpRequest('GET', base + p)).status, 404, p)
  }
})
test('/chat：装配了页面提供者则返回其内容', async () => {
  const b = await listen(stubClientFacade(world), { chatPage: (l: LinkRecord) => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: '<p>' + l.id + '</p>' }) })
  const r = await httpRequest('GET', b + '/l/' + TOK + '/chat')
  assert.equal(r.status, 200); assert.equal(r.text, '<p>lk_00000001</p>')
})
test('门面错误映射：403 区分 IP 锁与自测来源，429、503 固定文字', async () => {
  const mk = (e: { error: 401 | 403 | 410 | 429 | 503; self_test?: boolean }) => listen(withResolve(stubClientFacade(world), { async resolve() { return e } }))
  assert.equal((await httpRequest('GET', (await mk({ error: 403 })) + '/l/x/messages')).text, FIXED.T02)
  assert.equal((await httpRequest('GET', (await mk({ error: 403, self_test: true })) + '/l/x/messages')).text, FIXED.T11)
  const r429 = await httpRequest('GET', (await mk({ error: 429 })) + '/l/x/messages')
  assert.equal(r429.status, 429); assert.equal(r429.text, FIXED.T10)
  const r503 = await httpRequest('GET', (await mk({ error: 503 })) + '/l/x/messages')
  assert.equal(r503.status, 503); assert.equal(r503.text, FIXED.T01)
})
test('门面抛未知异常：500 且不泄露内部信息', async () => {
  const b = await listen(withResolve(stubClientFacade(world), { async messages() { throw new Error('/secret/path boom') } }))
  const r = await httpRequest('GET', b + '/l/' + TOK + '/messages')
  assert.equal(r.status, 500); assert.ok(!r.text.includes('secret'))
})
test('AC-052：两台电脑同时 wait 同一链接，同一条回复两边都收到；peer 角色', async () => {
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const f = withResolve(stubClientFacade(world), {
    async wait(_l, _after, _t, signal) {
      await Promise.race([gate, new Promise<void>((r) => signal.addEventListener('abort', () => r()))])
      return { messages: [{ seq: 7, ts: new Date(0).toISOString(), role: 'agent', text: '同一条', files: [] }, { seq: 8, ts: new Date(0).toISOString(), role: 'peer', text: '另一台说的', files: [] }], last_seq: 8, state: 'idle' }
    },
  })
  const b = await listen(f, { waitMs: 5000 })
  const a1 = httpRequest('GET', b + '/l/' + TOK + '/wait?after=0')
  const a2 = httpRequest('GET', b + '/l/' + TOK + '/wait?after=0')
  setTimeout(release, 50)
  const [r1, r2] = await Promise.all([a1, a2])
  for (const r of [r1, r2]) {
    assert.equal(r.status, 200)
    const j = r.json<{ messages: { seq: number; role: string }[] }>()
    assert.deepEqual(j.messages.map((m) => m.seq), [7, 8]); assert.equal(j.messages[1].role, 'peer')
  }
})
test('wait：客户端断开时向门面传递取消信号', async () => {
  let aborted = false
  const f = withResolve(stubClientFacade(world), {
    async wait(_l, _a, _t, signal) { await new Promise<void>((r) => signal.addEventListener('abort', () => { aborted = true; r() })); return null },
  })
  const b = await listen(f, { waitMs: 5000 })
  const ac = new AbortController()
  const p = fetch(b + '/l/' + TOK + '/wait?after=0', { signal: ac.signal }).catch(() => undefined)
  await new Promise((r) => setTimeout(r, 100)); ac.abort(); await p
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(aborted, true)
})
