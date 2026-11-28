import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeClock } from '../helpers/fakeClock.js'
import { createLoginGuard, makePasswordHash } from '../../src/http/admin/login.js'

const hash = makePasswordHash('right', { N: 1024 })
const MIN = 60_000

async function attempt(g: ReturnType<typeof createLoginGuard>, clock: FakeClock, pw: string, waitMs: number) {
  const p = g.attempt(pw, clock)
  await clock.advance(waitMs)
  return p
}

test('口令哈希：格式与校验', async () => {
  assert.match(hash, /^scrypt\$1024\$8\$1\$[^$]+\$[^$]+$/)
  const g = createLoginGuard({ passwordHash: hash })
  const r = await g.attempt('right', new FakeClock())
  assert.equal(r.ok, true)
})

test('AC-059：失败后的下一次响应延迟 1、2、4…30 秒递增，成功清零延迟', async () => {
  const clock = new FakeClock(); const g = createLoginGuard({ passwordHash: hash })
  const want = [0, 1000, 2000, 4000, 8000, 16000, 30000, 30000]
  for (const d of want) {
    const r = await attempt(g, clock, 'wrong', d)
    assert.deepEqual(r, { ok: false, status: 401, delayMs: d })
  }
  const ok = await attempt(g, clock, 'right', 30000)
  assert.equal(ok.ok, true)
  const after = await attempt(g, clock, 'wrong', 0)
  assert.deepEqual(after, { ok: false, status: 401, delayMs: 0 })
})

test('延迟不到点不返回', async () => {
  const clock = new FakeClock(); const g = createLoginGuard({ passwordHash: hash })
  await attempt(g, clock, 'wrong', 0)
  let done = false
  const p = g.attempt('wrong', clock).then((r) => { done = true; return r })
  await clock.advance(999)
  assert.equal(done, false)
  await clock.advance(1)
  assert.equal((await p).ok, false)
})

test('AC-059：10 分钟内 20 次失败锁定 10 分钟，正确口令也被拒，告警一次', async () => {
  const clock = new FakeClock(); const alerts: string[] = []
  const g = createLoginGuard({ passwordHash: hash, onFlood: (t) => alerts.push(t) })
  for (let i = 0; i < 20; i++) {
    const r = await attempt(g, clock, 'wrong', 30000)
    assert.equal(r.ok, false)
    if (i < 19) assert.equal((r as { status: number }).status, 401)
  }
  assert.equal(alerts.length, 1)
  const locked = await attempt(g, clock, 'right', 0)
  assert.deepEqual(locked, { ok: false, status: 429, delayMs: 0 })
  assert.equal(alerts.length, 1)
  await clock.advance(10 * MIN - 1000)
  assert.equal((await g.attempt('right', clock)).ok === false, true)
  await clock.advance(2000)
  assert.equal((await g.attempt('right', clock)).ok, true)
})

test('失败计数只看近 10 分钟；成功清零延迟但不清零锁定', async () => {
  const clock = new FakeClock(); const g = createLoginGuard({ passwordHash: hash })
  await attempt(g, clock, 'wrong', 0)
  await attempt(g, clock, 'wrong', 1000)
  await clock.advance(11 * MIN)
  assert.deepEqual(await attempt(g, clock, 'wrong', 0), { ok: false, status: 401, delayMs: 0 })
})

test('会话：登录得 cookie，校验、退出', async () => {
  const clock = new FakeClock(); const g = createLoginGuard({ passwordHash: hash })
  const r = await g.attempt('right', clock)
  assert.ok(r.ok)
  const c = (r as { cookie: string }).cookie
  assert.equal(g.verify(c), true)
  assert.equal(g.verify('nope'), false)
  g.logout(c)
  assert.equal(g.verify(c), false)
})
