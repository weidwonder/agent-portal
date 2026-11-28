import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { startAdmin, PASSWORD, type AdminEnv } from './adminHarness.js'
import { makeEnv, PASSWORD as PORTAL_PASSWORD, type Env } from '../helpers/portalEnv.js'
import type { HttpResult } from '../helpers/httpClient.js'

const NEXT = 'brand new secret'
const body = (current: unknown, next: unknown): string => JSON.stringify({ current, next })

/** 登录响应在假时钟的延迟之后才返回：边等边推进假时钟，直到响应回来。 */
async function drive<T>(clock: { advance(ms: number): Promise<void> }, p: Promise<T>): Promise<T> {
  let done = false
  const w = p.finally(() => { done = true })
  while (!done) { await clock.advance(1000); await new Promise((r) => setTimeout(r, 10)) }
  return w
}

interface Rec { hashes: string[]; events: { type: string; text: string }[] }
function recorder(): { rec: Rec; deps: { persistPasswordHash(h: string): Promise<void>; logEvent(e: { type: string; text: string }): Promise<void> } } {
  const rec: Rec = { hashes: [], events: [] }
  return { rec, deps: { persistPasswordHash: async (h) => { rec.hashes.push(h) }, logEvent: async (e) => { rec.events.push(e) } } }
}

const change = (e: AdminEnv, cookie: string | undefined, current: unknown, next: unknown, o: { origin?: string | null } = {}): Promise<HttpResult> =>
  e.req('POST', '/admin/api/password', { ...(cookie ? { cookie } : {}), ...(o.origin !== undefined ? { origin: o.origin } : {}), body: body(current, next) })
const loginWith = (e: AdminEnv, password: string): Promise<HttpResult> => drive(e.clock, e.req('POST', '/admin/api/login', { body: JSON.stringify({ password }) }))

test('改口令成功：旧口令登录失败、新口令登录成功、其他会话失效而当前会话保留', async () => {
  const { rec, deps } = recorder()
  const e = await startAdmin(deps)
  try {
    const a = await e.login(); const b = await e.login()
    const r = await change(e, a, PASSWORD, NEXT)
    assert.equal(r.status, 200, r.text)
    assert.equal((await e.req('GET', '/admin/api/me', { cookie: a })).status, 200, '当前会话保留')
    assert.equal((await e.req('GET', '/admin/api/me', { cookie: b })).status, 401, '其他会话失效')
    assert.equal((await loginWith(e, PASSWORD)).status, 401, '旧口令不能再登录')
    assert.equal((await loginWith(e, NEXT)).status, 200, '新口令可以登录')
    assert.equal(rec.hashes.length, 1)
    assert.match(rec.hashes[0], /^scrypt\$\d+\$\d+\$\d+\$/)
    assert.ok(!rec.hashes[0].includes(NEXT))
    assert.deepEqual(rec.events, [{ type: 'admin_password_changed', text: '管理口令已修改' }])
    for (const s of [r.text, JSON.stringify(rec.events), rec.hashes[0]]) assert.ok(!s.includes(NEXT) && !s.includes(PASSWORD))
  } finally { await e.close() }
})

test('当前口令错误：401、不落盘、不留痕，且与登录共用失败计数（累计 20 次锁定，锁定期间正确口令也 429）', async () => {
  const { rec, deps } = recorder()
  const e = await startAdmin(deps)
  try {
    const cookie = await e.login()
    for (let i = 0; i < 10; i++) {
      const r = await drive(e.clock, change(e, cookie, 'wrong ' + i, NEXT))
      assert.equal(r.status, 401); assert.deepEqual(JSON.parse(r.text), { error: 'bad_password' })
    }
    assert.equal((await e.req('GET', '/admin/api/me', { cookie })).status, 200, '改口令失败不踢掉会话')
    for (let i = 0; i < 10; i++) assert.equal((await loginWith(e, 'nope ' + i)).status, 401)
    assert.equal(e.floods.length, 1)
    assert.equal((await change(e, cookie, PASSWORD, NEXT)).status, 429)
    assert.equal((await loginWith(e, PASSWORD)).status, 429)
    assert.deepEqual(rec.hashes, []); assert.deepEqual(rec.events, [])
  } finally { await e.close() }
})

test('失败的改口令像失败的登录一样产生递增延迟', async () => {
  const { deps } = recorder()
  const e = await startAdmin(deps)
  try {
    const cookie = await e.login()
    assert.equal((await change(e, cookie, 'wrong', NEXT)).status, 401)
    let settled = false
    const p = change(e, cookie, PASSWORD, NEXT).then((r) => { settled = true; return r })
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(settled, false, '前面有一次失败，这次要先等')
    assert.equal((await drive(e.clock, p)).status, 200)
  } finally { await e.close() }
})

test('未登录 401；来源不对 403；两种情况都不改口令', async () => {
  const { rec, deps } = recorder()
  const e = await startAdmin(deps)
  try {
    assert.equal((await change(e, undefined, PASSWORD, NEXT)).status, 401)
    const cookie = await e.login()
    assert.equal((await change(e, cookie, PASSWORD, NEXT, { origin: 'http://evil.example' })).status, 403)
    assert.equal((await change(e, cookie, PASSWORD, NEXT, { origin: null })).status, 403)
    assert.deepEqual(rec.hashes, [])
    assert.equal((await loginWith(e, PASSWORD)).status, 200)
  } finally { await e.close() }
})

test('新口令不合规一律 422 且不计入失败：太短、与当前相同、缺字段、类型不对', async () => {
  const { rec, deps } = recorder()
  const e = await startAdmin(deps)
  try {
    const cookie = await e.login()
    for (const [cur, next] of [[PASSWORD, '1234567'], [PASSWORD, PASSWORD], [PASSWORD, ''], [PASSWORD, undefined], [PASSWORD, 12345678], ['wrong', 'short']] as const) {
      const r = await change(e, cookie, cur, next)
      assert.equal(r.status, 422, JSON.stringify([cur, next]) + ' ' + r.text)
      assert.ok(!r.text.includes(PASSWORD))
    }
    assert.deepEqual(rec.hashes, [])
    assert.equal((await e.req('POST', '/admin/api/password', { cookie, body: '{' })).status, 400)
    // 上面没有一次计入失败：紧接着改口令不需要等待
    assert.equal((await change(e, cookie, PASSWORD, NEXT)).status, 200)
  } finally { await e.close() }
})

test('服务端没有接入口令存储时回 501；落盘失败回 500，旧口令与其他会话原样可用，报错里没有口令', async () => {
  const none = await startAdmin()
  try {
    const cookie = await none.login()
    assert.equal((await change(none, cookie, PASSWORD, NEXT)).status, 501)
  } finally { await none.close() }
  const e = await startAdmin({ persistPasswordHash: async () => { throw new Error('disk full') }, logEvent: async () => {} })
  try {
    const a = await e.login(); const b = await e.login()
    const r = await change(e, a, PASSWORD, NEXT)
    assert.equal(r.status, 500)
    assert.ok(!r.text.includes(NEXT) && !r.text.includes(PASSWORD))
    assert.equal((await e.req('GET', '/admin/api/me', { cookie: b })).status, 200)
    assert.equal((await loginWith(e, PASSWORD)).status, 200)
    assert.equal((await loginWith(e, NEXT)).status, 401)
  } finally { await e.close() }
})

// ---- 真实装配：写回 config.json、events.log、重载与新会话 ----

async function portalLogin(env: Env, password: string): Promise<{ status: number; cookie: string }> {
  const p = fetch(env.admin + '/admin/api/login', { method: 'POST', headers: { origin: env.admin, 'content-type': 'application/json' }, body: JSON.stringify({ password }) })
  const res = await drive(env.clock, p)
  await res.text()
  return { status: res.status, cookie: (res.headers.get('set-cookie') ?? '').split(';')[0] }
}

test('真实装配：新散列原子写回 config.json 的 admin.password_hash，其余字段与权限保留；运行中的服务立刻认新口令；重载不回退', async () => {
  const env = await makeEnv({ config: { notify: { system: false }, extra_unknown_field: { keep: ['me'] } } })
  try {
    const cfgPath = join(env.tmp.dir, 'config.json')
    const before = JSON.parse(await readFile(cfgPath, 'utf8')) as Record<string, any>
    const mode = (await stat(cfgPath)).mode & 0o777
    const other = await portalLogin(env, PORTAL_PASSWORD)
    assert.equal(other.status, 200)

    const r = await env.api('POST', '/password', { current: PORTAL_PASSWORD, next: NEXT })
    assert.equal(r.status, 200, r.text)

    const after = JSON.parse(await readFile(cfgPath, 'utf8')) as Record<string, any>
    assert.notEqual(after.admin.password_hash, before.admin.password_hash)
    assert.match(after.admin.password_hash, /^scrypt\$/)
    const strip = (c: Record<string, any>): unknown => ({ ...c, admin: { ...c.admin, password_hash: '' } })
    assert.deepEqual(strip(after), strip(before), '除口令散列外一个字段都不变')
    assert.equal((await readFile(cfgPath, 'utf8')).endsWith('\n'), true)
    assert.equal((await stat(cfgPath)).mode & 0o777, mode)
    assert.deepEqual((await readdir(dirname(cfgPath))).filter((n) => n.endsWith('.tmp')), [], '临时文件已 rename 掉')
    assert.ok(!JSON.stringify(after).includes(NEXT))

    assert.equal((await env.api('GET', '/me')).status, 200, '当前会话保留')
    const stale = await fetch(env.admin + '/admin/api/me', { headers: { cookie: other.cookie } })
    assert.equal(stale.status, 401, '其他会话失效'); await stale.text()
    assert.equal((await portalLogin(env, PORTAL_PASSWORD)).status, 401)
    assert.equal((await portalLogin(env, NEXT)).status, 200)

    const reload = await env.portal.reload()
    assert.equal(reload.ok, true)
    assert.ok(!(reload.ignored ?? []).includes('admin.password_hash'), '内存与文件一致，重载没有口令差异')
    assert.equal((await portalLogin(env, NEXT)).status, 200)

    const log = await readFile(join(env.cfg.data_dir, 'events.log'), 'utf8')
    const lines = log.trim().split('\n').filter((l) => l.includes('admin_password_changed'))
    assert.equal(lines.length, 1)
    assert.match(lines[0], /\| admin_password_changed \| - \| - \| 管理口令已修改$/)
    assert.ok(!log.includes(NEXT) && !log.includes(PORTAL_PASSWORD) && !log.includes(after.admin.password_hash))
  } finally { await env.close() }
})
