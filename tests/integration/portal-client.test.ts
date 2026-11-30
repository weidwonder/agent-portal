import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { T } from '../../src/guard/texts.js'
import { drive, http, makeEnv, newLink, sleep } from '../helpers/portalEnv.js'

const eventsLog = (dir: string): Promise<string> => readFile(join(dir, 'events.log'), 'utf8').catch(() => '')

test('AC-004 入口人/AI 判据：Accept、Sec-Fetch-Dest、format 覆盖', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const get = (headers: Record<string, string>, q = '') => http(e.client, 'GET', l.base + q, { headers })
    const isHtml = (r: { headers: Headers }): boolean => /text\/html/.test(r.headers.get('content-type') ?? '')
    assert.equal(isHtml(await get({ accept: 'text/html' })), true)
    assert.equal(isHtml(await get({ 'sec-fetch-dest': 'document' })), true)
    assert.equal(isHtml(await get({})), false)
    assert.equal(isHtml(await get({ accept: '*/*' })), false)
    assert.equal(isHtml(await get({ accept: 'text/html' }, '?format=md')), false)
    assert.equal(isHtml(await get({ accept: '*/*' }, '?format=html')), true)
    const md = await get({})
    assert.match(md.text, /^# /)
    assert.ok(md.text.includes('2'), '含有效期')
  } finally { await e.close() }
})

test('AC-058 入口页请求（聊天工具的预览机器人）不占用对方 IP、不更新最后活动、不触发新 IP 通知', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    await http(e.client, 'GET', l.base, { headers: { accept: 'text/html' } })
    const disk = async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8'))
    let d = await disk()
    assert.equal(d.client.ip, undefined); assert.equal(d.client.last_seen, undefined); assert.deepEqual(d.client.ips_seen, [])
    assert.ok(!(await eventsLog(e.cfg.data_dir)).includes('new_ip'))
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 200)
    d = await disk()
    assert.equal(d.client.ip, '127.0.0.1'); assert.ok(d.client.first_seen && d.client.last_seen)
    assert.deepEqual(d.client.ips_seen, ['127.0.0.1'])
  } finally { await e.close() }
})

test('AC-006 上传与错误码：重复提示、可执行扩展名拒收、超限 413 并暂停、BOM、令牌错 401', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { scenario: 'plain', params: {}, exclude_paths: [], limits: { file_mb: 1 } })
    const up = (name: string, body: string | Uint8Array) => http(e.client, 'PUT', l.base + '/upload?name=' + encodeURIComponent(name), { body })
    const a = await up('需求 图片.txt', 'same content')
    assert.equal(a.status, 200, a.text); assert.equal(a.json.name, '需求 图片.txt'); assert.equal(a.json.dup_of, undefined)
    const b = await up('copy.txt', 'same content')
    assert.equal(b.json.dup_of, a.json.id)
    assert.ok(a.json.id !== b.json.id)
    assert.equal((await up('run.exe', 'x')).status, 415)
    assert.equal((await up('run.SH', 'x')).status, 415)
    const inbox = join(l.root, 'inbox')
    const { readdir } = await import('node:fs/promises')
    assert.deepEqual((await readdir(inbox)).sort(), ['0001-需求 图片.txt'], '重复文件不重复进入 inbox')
    const bom = await http(e.client, 'POST', l.base + '/say?files=' + a.json.id, { body: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('带 BOM 的话', 'utf8')]) })
    assert.equal(bom.status, 200)
    const stored = (await e.api('GET', '/links/' + l.id)).json.messages.find((m: { role: string }) => m.role === 'client')
    assert.equal(stored.text, '带 BOM 的话'); assert.deepEqual(stored.file_ids, [a.json.id])
    assert.equal((await http(e.client, 'POST', l.base + '/say?files=f_deadbeef', { body: 'x' })).status, 400)
    const big = await up('big.bin', new Uint8Array(1024 * 1024 + 1))
    assert.equal(big.status, 413)
    const detail = (await e.api('GET', '/links/' + l.id)).json
    assert.equal(detail.link.paused.reason, 'file_size'); assert.equal(detail.display_status, 'help')
    assert.equal((await e.api('GET', '/asks?status=pending')).json[0].origin, 'system')
    assert.equal((await http(e.client, 'GET', '/l/WRONGTOKENWRONG/messages')).status, 401)
    assert.ok(!(await readdir(join(e.cfg.data_dir, 'links', l.id, 'files'))).some((n) => n.endsWith('.part')))
  } finally { await e.close() }
})

test('AC-006 wait：无新消息 204 并带状态头；游标丢失后 messages 补发不丢不重', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const pending = http(e.client, 'GET', l.base + '/wait?after=0')
    await sleep(100)
    await e.clock.advance(25_000)
    const r = await pending
    assert.equal(r.status, 204); assert.equal(r.headers.get('x-portal-state'), 'idle'); assert.ok(r.headers.get('x-portal-expires'))
    e.fake.reply('第一条').reply('第二条')
    await http(e.client, 'POST', l.base + '/say', { body: 'q1' })
    await drive(e, async () => (await http(e.client, 'GET', l.base + '/messages?after=0')).json.messages.length >= 1, { what: '第一条回复' })
    await http(e.client, 'POST', l.base + '/say', { body: 'q2' })
    await drive(e, async () => (await http(e.client, 'GET', l.base + '/messages?after=0')).json.messages.length >= 2, { what: '第二条回复' })
    const all = (await http(e.client, 'GET', l.base + '/messages?after=0&limit=50')).json
    assert.deepEqual(all.messages.map((m: { text: string }) => m.text), ['第一条', '第二条'])
    const tail = (await http(e.client, 'GET', l.base + '/messages?after=' + all.messages[0].seq)).json
    assert.deepEqual(tail.messages.map((m: { text: string }) => m.text), ['第二条'])
    const w = await http(e.client, 'GET', l.base + '/wait?after=0')
    assert.equal(w.status, 200); assert.equal(w.json.messages.length, 2); assert.equal(w.json.last_seq, all.last_seq)
  } finally { await e.close() }
})

test('AC-012 IP 锁：锁定后别的 IP 403 且通知一次；解锁恢复；新 IP 业务请求放行并通知', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    assert.equal((await e.api('POST', '/links/' + l.id + '/ip-lock', { locked: true })).status, 409, '无 IP 不能锁')
    await http(e.client, 'GET', l.base + '/messages') // 记录 127.0.0.1
    assert.equal((await e.api('POST', '/links/' + l.id + '/ip-lock', { locked: true })).status, 200)
    const f = e.portal.client
    assert.deepEqual(await f.resolve(l.token, '10.1.1.1'), { error: 403 })
    assert.deepEqual(await f.resolve(l.token, '10.1.1.1'), { error: 403 })
    assert.ok('link' in await f.resolve(l.token, '127.0.0.1'))
    assert.equal(((await eventsLog(e.cfg.data_dir)).match(/ip_mismatch/g) ?? []).length, 1, '10 分钟内同 IP 不重复通知')
    assert.equal((await e.api('POST', '/links/' + l.id + '/ip-lock', { locked: false })).status, 200)
    const r = await f.resolve(l.token, '10.1.1.1')
    assert.ok('link' in r)
    await f.noteRequest((r as { link: never }).link, '10.1.1.1', {}, false)
    await f.noteRequest((r as { link: never }).link, '10.1.1.1', {}, false)
    assert.equal(((await eventsLog(e.cfg.data_dir)).match(/new_ip/g) ?? []).length, 1, '每个新 IP 通知一次')
    const disk = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8'))
    assert.deepEqual(disk.client.ips_seen, ['127.0.0.1', '10.1.1.1']); assert.equal(disk.client.ip, '127.0.0.1')
  } finally { await e.close() }
})

test('AC-052 多台电脑：同一回复两边都收到；A 的发话在 B 处是 peer、A 自己不回显', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const f = e.portal.client
    const link = (await e.portal.core.stores.links.get(l.id))!
    const ac = new AbortController()
    const waitB = f.wait(link, 0, 60_000, ac.signal, { ip: '10.1.1.2' })
    await sleep(50)
    e.fake.reply('统一回复')
    await f.say(link, '来自 A', [], { ip: '10.1.1.1' })
    const b = await waitB
    assert.deepEqual(b!.messages.map((m) => m.role + ':' + m.text), ['peer:来自 A'])
    await drive(e, async () => (await f.messages(link, 0, 50, { ip: '10.1.1.2' })).messages.some((m) => m.text === '统一回复'), { what: '回复' })
    const a = await f.messages(link, 0, 50, { ip: '10.1.1.1' })
    const bAll = await f.messages(link, 0, 50, { ip: '10.1.1.2' })
    assert.deepEqual(a.messages.map((m) => m.role + ':' + m.text), ['agent:统一回复'])
    assert.deepEqual(bAll.messages.map((m) => m.role + ':' + m.text), ['peer:来自 A', 'agent:统一回复'])
    const sent = e.fake.received.at(-1)!
    assert.ok(sent.text.includes('[对方·' + l.tag) && !sent.text.includes('peer'), '代理收到的信封只标对方')
    ac.abort()
  } finally { await e.close() }
})

test('AC-013 / AC-035 路由面：客户端口没有管理与代理路由；代理密钥只能操作自己的链接；管理接口要登录与同源', async () => {
  const e = await makeEnv({ noLogin: true })
  try {
    const { PASSWORD } = await import('../helpers/portalEnv.js')
    const login = await fetch(e.admin + '/admin/api/login', { method: 'POST', headers: { origin: e.admin, 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })
    const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]
    const mk = async (label: string) => (await fetch(e.admin + '/admin/api/links', { method: 'POST', headers: { origin: e.admin, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ scenario: 'prd', params: { project: e.project, branch: 'main' }, label, ttl_days: 7, runner: 'fake' }) }).then((r) => r.json())) as { link: { id: string } }
    const l1 = await mk('甲'); const l2 = await mk('乙')
    const keyOf = async (id: string): Promise<string> => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8')).agent_key
    assert.equal((await http(e.client, 'GET', '/admin/api/links')).status, 404)
    assert.equal((await http(e.client, 'GET', '/admin/')).status, 404)
    assert.equal((await http(e.client, 'GET', '/agent/whoami')).status, 404)
    assert.equal((await http(e.agentBase, 'GET', '/admin/api/links')).status, 404)
    assert.equal((await http(e.agentBase, 'GET', '/agent/whoami')).status, 401)
    assert.equal((await http(e.agentBase, 'GET', '/agent/whoami', { headers: { authorization: 'Bearer nope' } })).status, 401)
    const w1 = await http(e.agentBase, 'GET', '/agent/whoami', { headers: { authorization: 'Bearer ' + await keyOf(l1.link.id) } })
    const w2 = await http(e.agentBase, 'GET', '/agent/whoami', { headers: { authorization: 'Bearer ' + await keyOf(l2.link.id) } })
    assert.equal(w1.json.link_id, l1.link.id); assert.equal(w2.json.link_id, l2.link.id)
    assert.equal((await http(e.admin, 'GET', '/admin/api/links')).status, 401)
    assert.equal((await fetch(e.admin + '/admin/api/links/' + l1.link.id + '/revoke', { method: 'POST', headers: { origin: 'http://evil.example', cookie } })).status, 403)
    assert.equal((await fetch(e.admin + '/admin/api/links/' + l1.link.id + '/revoke', { method: 'POST', headers: { cookie } })).status, 403)
    // 使用不存在令牌的请求同 IP 一分钟内超 20 次得 429；持有有效令牌的请求不受影响
    for (let i = 0; i < 20; i++) assert.equal((await http(e.client, 'GET', '/l/NOSUCHTOKEN' + i + '/messages')).status, 401)
    const t = await http(e.client, 'GET', '/l/NOSUCHTOKENX/messages')
    assert.equal(t.status, 429); assert.equal(t.text, T.T10)
    const tok = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l1.link.id, 'link.json'), 'utf8')).token
    assert.equal((await http(e.client, 'GET', '/l/' + tok + '/messages')).status, 200)
    // 管理接口返回里没有代理密钥
    const list = await (await fetch(e.admin + '/admin/api/links/' + l1.link.id, { headers: { cookie } })).text()
    assert.ok(!list.includes(await keyOf(l1.link.id)))
  } finally { await e.close() }
})

test('AC-034 / AC-057 出站：令牌与暗号改发 T07 并告警；内部路径遮蔽为末段', async () => {
  const e = await makeEnv()
  try {
    const a = await newLink(e); const b = await newLink(e, { label: '乙' })
    const send = (key: string, text: string) => http(e.agentBase, 'POST', '/agent/say', { headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
    assert.equal((await send(a.key, '这是别人的链接 ' + b.token)).status, 200)
    assert.equal((await send(a.key, '我的暗号是 ' + a.tag)).status, 200)
    assert.equal((await send(a.key, '工作区在 ' + a.root + '/repo/docs/prd-notes.md 请看')).status, 200)
    const msgs = (await http(e.client, 'GET', a.base + '/messages?after=0')).json.messages.map((m: { text: string }) => m.text)
    assert.deepEqual(msgs, [T.T07, T.T07, '工作区在 …/prd-notes.md 请看'])
    const log = await eventsLog(e.cfg.data_dir)
    assert.equal((log.match(/outbound_blocked/g) ?? []).length, 2)
    assert.ok(!log.includes(b.token) && !log.includes(a.tag))
  } finally { await e.close() }
})

test('AC-040 对话页：/chat 与同目录静态资源经令牌解析提供，资源路径防护，错误令牌 401', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const page = await http(e.client, 'GET', l.base + '/chat')
    assert.equal(page.status, 200); assert.match(page.headers.get('content-type') ?? '', /text\/html/)
    for (const ref of [...page.text.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1])) {
      const r = await http(e.client, 'GET', l.base + '/' + ref)
      assert.equal(r.status, 200, ref)
    }
    assert.match((await http(e.client, 'GET', l.base + '/chat/chat.mjs')).headers.get('content-type') ?? '', /javascript/)
    assert.equal((await http(e.client, 'GET', l.base + '/chat/..%2F..%2Fpackage.json')).status, 404)
    assert.equal((await http(e.client, 'GET', l.base + '/chat/nope.js')).status, 404)
    const shared = await http(e.client, 'GET', l.base + '/shared/markdown.mjs')
    assert.equal(shared.status, 200); assert.match(shared.headers.get('content-type') ?? '', /javascript/); assert.match(shared.text, /renderMarkdown/)
    assert.equal((await http(e.client, 'GET', l.base + '/shared/markdown.css')).status, 200)
    for (const p of ['/shared', '/shared/', '/shared/nope.mjs', '/shared/..%2Fchat%2Fchat.mjs', '/chat/shared/markdown.mjs']) assert.equal((await http(e.client, 'GET', l.base + p)).status, 404, p)
    assert.equal((await http(e.client, 'GET', '/l/WRONGTOKENWRONG/shared/markdown.mjs')).status, 401)
    assert.equal((await http(e.client, 'GET', '/l/WRONGTOKENWRONG/chat/chat.mjs')).status, 401)
    const disk = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8'))
    assert.ok(disk.client.last_seen, '对话页资源请求按业务请求计数')
  } finally { await e.close() }
})
