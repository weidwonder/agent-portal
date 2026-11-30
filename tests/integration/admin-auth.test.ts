import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startAdmin, PASSWORD, type AdminEnv } from './adminHarness.js'
import type { HttpResult } from '../helpers/httpClient.js'

/** 登录响应在假时钟的延迟之后才返回：边等边推进假时钟，直到响应回来。 */
async function drive(e: AdminEnv, p: Promise<HttpResult>): Promise<HttpResult> {
  let done = false
  const w = p.finally(() => { done = true })
  while (!done) { await e.clock.advance(1000); await new Promise((r) => setTimeout(r, 10)) }
  return w
}

const body = (password: string): string => JSON.stringify({ password })

test('AC-035：未登录访问管理接口 401，登录页静态资源不需要登录', async () => {
  const e = await startAdmin()
  try {
    for (const [m, p] of [['GET', '/admin/api/links'], ['GET', '/admin/api/me'], ['GET', '/admin/api/stream'], ['GET', '/admin/api/asks?status=pending'],
      ['GET', '/admin/api/settings'], ['POST', '/admin/api/links/lk_00000001/revoke'], ['GET', '/admin/api/links/lk_00000001/files.zip']]) {
      assert.equal((await e.req(m, p)).status, 401, m + ' ' + p)
    }
    assert.equal((await e.req('GET', '/admin/')).status, 200)
    assert.equal((await e.req('GET', '/admin')).text, '<title>admin</title>')
    assert.equal((await e.req('GET', '/admin/app.js')).headers['content-type'], 'text/javascript; charset=utf-8')
  } finally { await e.close() }
})

test('共用的渲染模块与样式在 /shared 下免登录提供，且只限 web/shared 目录', async () => {
  const e = await startAdmin()
  try {
    const dir = join(e.webRoot, '..', 'shared'); await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'markdown.mjs'), 'export {}'); await writeFile(join(dir, 'markdown.css'), '.md{}')
    const js = await e.req('GET', '/shared/markdown.mjs')
    assert.equal(js.status, 200); assert.equal(js.headers['content-type'], 'text/javascript; charset=utf-8'); assert.equal(js.text, 'export {}')
    assert.equal((await e.req('GET', '/shared/markdown.css')).status, 200)
    for (const p of ['/shared', '/shared/', '/shared/nope.mjs', '/shared/..%2Fweb%2Fapp.js', '/shared/%2e%2e/web/index.html']) assert.equal((await e.req('GET', p)).status, 404, p)
  } finally { await e.close() }
})

test('AC-039：口令错误 401，登录成功设 HttpOnly + SameSite=Strict 的 cookie，/me 与退出', async () => {
  const e = await startAdmin()
  try {
    const bad = await e.req('POST', '/admin/api/login', { body: body('nope') })
    assert.equal(bad.status, 401); assert.equal(bad.headers['set-cookie'], undefined)
    const ok = await drive(e, e.req('POST', '/admin/api/login', { body: body(PASSWORD) }))
    assert.equal(ok.status, 200)
    const sc = ok.headers['set-cookie']; assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/)
    const cookie = sc.split(';')[0]
    assert.equal((await e.req('GET', '/admin/api/me', { cookie })).status, 200)
    assert.equal((await e.req('POST', '/admin/api/logout', { cookie })).status, 200)
    assert.equal((await e.req('GET', '/admin/api/me', { cookie })).status, 401)
  } finally { await e.close() }
})

test('AC-035：写接口校验 Origin 与 Host 同源；缺 Origin 或伪造都 403；读接口不受影响', async () => {
  const e = await startAdmin()
  try {
    const cookie = await e.login()
    assert.equal((await e.req('POST', '/admin/api/links/lk_00000001/revoke', { cookie })).status, 200)
    assert.equal((await e.req('POST', '/admin/api/links/lk_00000001/revoke', { cookie, origin: 'http://evil.example' })).status, 403)
    assert.equal((await e.req('POST', '/admin/api/links/lk_00000001/revoke', { cookie, origin: null })).status, 403)
    assert.equal((await e.req('POST', '/admin/api/login', { origin: 'http://evil.example', body: body(PASSWORD) })).status, 403)
    assert.equal((await e.req('PUT', '/admin/api/settings', { cookie, origin: 'http://evil.example', body: '{}' })).status, 403)
    assert.equal((await e.req('DELETE', '/admin/api/links/lk_00000001/files', { cookie, origin: 'http://evil.example' })).status, 403)
    assert.deepEqual(e.world.calls.filter((c) => c === 'admin.revoke').length, 1)
    assert.equal((await e.req('GET', '/admin/api/links', { cookie, headers: { origin: 'http://evil.example' } })).status, 200)
  } finally { await e.close() }
})

test('Host 不是回环名（DNS 重绑定）一律 403', async () => {
  const e = await startAdmin()
  try {
    const cookie = await e.login()
    const status = await new Promise<number>((resolve, reject) => {
      const url = new URL(e.base + '/admin/api/links')
      const q = request({ host: url.hostname, port: url.port, path: url.pathname, headers: { host: 'evil.example', cookie } }, (res) => { res.resume(); resolve(res.statusCode ?? 0) })
      q.on('error', reject); q.end()
    })
    assert.equal(status, 403)
  } finally { await e.close() }
})

test('AC-059：登录失败延迟递增、20 次失败锁定 429 并告警 login_flood，锁定期间正确口令也被拒', async () => {
  const e = await startAdmin()
  try {
    let status = 0
    for (let i = 0; i < 20; i++) {
      status = (await drive(e, e.req('POST', '/admin/api/login', { body: body('nope') }))).status
    }
    assert.equal(status, 401); assert.equal(e.floods.length, 1)
    const locked = await e.req('POST', '/admin/api/login', { body: body(PASSWORD) })
    assert.equal(locked.status, 429)
    await e.clock.advance(10 * 60_000 + 1000)
    assert.equal((await drive(e, e.req('POST', '/admin/api/login', { body: body(PASSWORD) }))).status, 200)
  } finally { await e.close() }
})
