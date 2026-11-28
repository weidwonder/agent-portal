import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lifecyclePass } from '../../src/core/lifecycle.js'
import { makeEnv, newLink, type Env } from '../helpers/portalEnv.js'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const expiringCount = async (e: Env, id: string): Promise<number> =>
  (await e.portal.core.stores.events.read(id)).filter((x) => x.kind === 'expiring_notified').length

// 到期提醒：剩余 <= min(24 小时, 总有效期的 25%) 才发
test('到期提醒：一天有效期的链接创建后不告警，剩 6 小时（总期 25%）才告警一次', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { ttl_days: 1 })
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 0, '刚创建，剩余 24 小时，不该告警')
    await e.clock.advance(17 * HOUR)
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 0, '剩 7 小时，还没到总期的 25%')
    await e.clock.advance(1 * HOUR + 60_000)
    await lifecyclePass(e.portal.core)
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 1, '剩不足 6 小时，只告警一次')
  } finally { await e.close() }
})

test('到期提醒：长有效期链接仍是到期前 24 小时提醒', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { ttl_days: 7 })
    await e.clock.advance(6 * DAY - HOUR)
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 0, '剩 25 小时')
    await e.clock.advance(2 * HOUR)
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 1, '剩 23 小时')
  } finally { await e.close() }
})

test('到期提醒：延期后按新的到期时间与新的总有效期重新判断，到点再告警一次', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { ttl_days: 1 })
    await e.clock.advance(19 * HOUR)
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 1)
    assert.equal((await e.api('POST', '/links/' + l.id + '/extend', { days: 1 })).status, 200)
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 1, '延期后剩约 29 小时，不再告警')
    await e.clock.advance(6 * HOUR) // 剩约 23 小时：旧的固定 24 小时规则会在这里告警
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 1, '新总期 2 天的 25% 是 12 小时，剩 23 小时不告警')
    await e.clock.advance(11 * HOUR + 60_000) // 剩不足 12 小时
    await lifecyclePass(e.portal.core)
    assert.equal(await expiringCount(e, l.id), 2, '新到期时间下到点再告警')
  } finally { await e.close() }
})
