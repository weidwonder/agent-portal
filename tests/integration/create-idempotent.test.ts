import { test } from 'node:test'
import assert from 'node:assert/strict'
import { drive, makeEnv, prdRequest } from '../helpers/portalEnv.js'

// 同一请求被连点两次不能建出两条链接：管理台给每次创建带 request_id，服务端按它去重。

const links = async (e: Awaited<ReturnType<typeof makeEnv>>) => (await e.api('GET', '/links')).json as { id: string }[]

test('同一个 request_id 并发提交两次只建一条链接，两次拿到同一份结果', async () => {
  const e = await makeEnv()
  try {
    const body = prdRequest({ request_id: 'req-aaaaaaaa-0001' })
    const [a, b] = await Promise.all([e.api('POST', '/links', body), e.api('POST', '/links', body)])
    assert.equal(a.status, 201); assert.equal(b.status, 201)
    assert.equal(a.json.link.id, b.json.link.id)
    assert.equal(a.json.url, b.json.url)
    assert.equal((await links(e)).length, 1)
    // 创建完成后重发（浏览器重试）仍是同一条
    const c = await e.api('POST', '/links', body)
    assert.equal(c.json.link.id, a.json.link.id)
    assert.equal((await links(e)).length, 1)
    await drive(e, async () => (await links(e)).length === 1, { what: '链接数稳定为 1' })
  } finally { await e.close() }
})

test('不带 request_id 的两次请求是两次独立创建（接口调用方自己负责去重）', async () => {
  const e = await makeEnv()
  try {
    const [a, b] = await Promise.all([e.api('POST', '/links', prdRequest()), e.api('POST', '/links', prdRequest())])
    assert.equal(a.status, 201); assert.equal(b.status, 201)
    assert.notEqual(a.json.link.id, b.json.link.id)
    assert.equal((await links(e)).length, 2)
  } finally { await e.close() }
})

test('不同 request_id 各建各的；校验失败不占用 request_id，改正后同一个 id 可以重试', async () => {
  const e = await makeEnv()
  try {
    const bad = await e.api('POST', '/links', prdRequest({ request_id: 'req-bbbbbbbb-0002', label: '' }))
    assert.equal(bad.status, 422)
    const ok = await e.api('POST', '/links', prdRequest({ request_id: 'req-bbbbbbbb-0002' }))
    assert.equal(ok.status, 201)
    const other = await e.api('POST', '/links', prdRequest({ request_id: 'req-cccccccc-0003' }))
    assert.equal(other.status, 201)
    assert.notEqual(other.json.link.id, ok.json.link.id)
    assert.equal((await links(e)).length, 2)
  } finally { await e.close() }
})

test('request_id 必须是 8–64 位的字母数字与 -_ ；不合法按 422 拒绝', async () => {
  const e = await makeEnv()
  try {
    for (const bad of ['short', 'has space in it!', 'x'.repeat(65), 12345678]) {
      const r = await e.api('POST', '/links', prdRequest({ request_id: bad }))
      assert.equal(r.status, 422, String(bad))
    }
    assert.equal((await links(e)).length, 0)
  } finally { await e.close() }
})
