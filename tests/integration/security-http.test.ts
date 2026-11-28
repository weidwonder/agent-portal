import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { http, makeEnv, newLink, PASSWORD } from '../helpers/portalEnv.js'

test('F12 管理口响应带防嵌入与内容安全头；登录 cookie 带 7 天 Max-Age', async () => {
  const e = await makeEnv({ noLogin: true })
  try {
    const page = await fetch(e.admin + '/admin/')
    assert.equal(page.headers.get('x-frame-options'), 'DENY')
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
    assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
    const res = await fetch(e.admin + '/admin/api/login', { method: 'POST', headers: { origin: e.admin, 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=604800/)
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
  } finally { await e.close() }
})

test('F14 外部事件 dedupe_key 超过 80 字符拒绝', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const post = (key: string) => http(e.agentBase, 'POST', '/agent/events', { headers: { authorization: 'Bearer ' + l.key, 'content-type': 'application/json' }, body: JSON.stringify({ title: 't', text: 'x', dedupe_key: key }) })
    assert.equal((await post('k'.repeat(81))).status, 422)
    assert.ok((await post('k'.repeat(80))).status < 300)
  } finally { await e.close() }
})

test('F10 自测链接：带转发头的请求按外部来源拒绝，直连放行', async () => {
  const e = await makeEnv({ config: { allow_unconfined: true } })
  try {
    const r = await e.api('POST', '/links', { scenario: 'prd', params: { project: 'Proj', branch: 'main' }, label: '自测', ttl_days: 1, runner: 'fake', self_test: true })
    assert.equal(r.status, 201, r.text)
    const token = (r.json.url as string).split('/l/')[1].split(/[/?]/)[0]
    assert.equal((await http(e.client, 'GET', '/l/' + token + '/messages')).status, 200)
    assert.equal((await http(e.client, 'GET', '/l/' + token + '/messages', { headers: { 'x-forwarded-for': '203.0.113.9' } })).status, 403)
  } finally { await e.close() }
})

test('F15 同一链接并发上传超过上限时多余的被拒（429）', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const big = Buffer.alloc(2 * 1024 * 1024, 1)
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => http(e.client, 'PUT', l.base + '/upload?name=f' + i + '.bin', { body: Buffer.concat([big, Buffer.from([i])]) })))
    const codes = results.map((r) => r.status)
    assert.ok(codes.includes(200), codes.join())
    assert.ok(codes.every((c) => c === 200 || c === 429), codes.join())
  } finally { await e.close() }
})

test('N8 合回失败：管理员只看到概括原因，原始报错进链接事件日志；进行中的链接要求先收回', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const early = await e.api('GET', '/links/' + l.id + '/merge-preview')
    assert.equal(early.status, 422); assert.match(early.text, /请先收回链接/)
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    await rename(e.project, e.project + '-moved')
    const r = await e.api('GET', '/links/' + l.id + '/merge-preview')
    assert.equal(r.status, 422)
    assert.match(r.text, /合回失败/)
    assert.ok(!r.text.includes(e.project), r.text)
    const log = await readFile(join(e.cfg.data_dir, 'links', l.id, 'events.jsonl'), 'utf8')
    assert.match(log, /merge_failed/)
  } finally { await e.close() }
})
