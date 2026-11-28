import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAskEngine } from '../../src/engine/asks.js'
import { T } from '../../src/guard/texts.js'
const { T05, T06 } = T
import { escalationPass, startEscalationTimer } from '../../src/engine/escalation.js'
import { createTakeoverEngine, noteAdminActivity } from '../../src/engine/takeover.js'
import { makeEnv, sampleRequest } from '../helpers/s3Env.js'

const MIN = 60_000
const holds = async (e: Awaited<ReturnType<typeof makeEnv>>) => (await e.stores.messages.readAll(e.link.id)).filter((m) => m.kind === 'hold').map((m) => m.text)

test('AC-049 求助兜底：每 10 分钟补发 T05；满 30 分钟管理员再提醒一次、对方恰一次 T06，求助继续有效', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    const { ask_id } = await eng.create(e.link, sampleRequest())
    const pass = () => escalationPass(e.deps)
    await e.clock.advance(9 * MIN); await pass()
    assert.equal((await holds(e)).length, 1)
    await e.clock.advance(1 * MIN); await pass()
    assert.deepEqual((await holds(e)).slice(1), [T05])
    await pass()
    assert.equal((await holds(e)).length, 2)
    await e.clock.advance(10 * MIN); await pass()
    assert.deepEqual((await holds(e)).slice(1), [T05, T05])
    await e.clock.advance(10 * MIN); await pass()
    assert.deepEqual((await holds(e)).slice(1), [T05, T05, T06])
    assert.equal(e.events.filter((v) => v.type === 'alert' && v.code === 'ask_unanswered').length, 1)
    const a = await e.stores.asks.get(e.link.id, ask_id)
    assert.equal(a?.status, 'pending'); assert.ok(a?.escalated_at)
    await e.clock.advance(60 * MIN); await pass()
    assert.equal((await holds(e)).length, 4)
    assert.equal(e.events.filter((v) => v.type === 'alert' && v.code === 'ask_unanswered').length, 1)
  } finally { await e.tmp.cleanup() }
})

test('AC-049 系统求助满 30 分钟只提醒管理员，不对对方发话', async () => {
  const e = await makeEnv()
  try {
    await createAskEngine(e.deps).createSystem(e.link, { kind: 'usage_pause', link_id: e.link.id, limit: 'daily_turns' })
    await e.clock.advance(31 * MIN); await escalationPass(e.deps)
    assert.equal(e.events.filter((v) => v.type === 'alert' && v.code === 'ask_unanswered').length, 1)
    assert.equal((await e.stores.messages.readAll(e.link.id)).length, 0)
  } finally { await e.tmp.cleanup() }
})

test('AC-049 接管兜底：满 30 分钟 takeover_idle，之后每 30 分钟一次；管理员回复后重新计时', async () => {
  const e = await makeEnv()
  try {
    const t = createTakeoverEngine(e.deps, createAskEngine(e.deps))
    await t.takeover(e.link.id, { cancelAsk: false })
    const idle = () => e.events.filter((v) => v.type === 'alert' && v.code === 'takeover_idle').length
    await e.clock.advance(29 * MIN); await escalationPass(e.deps); assert.equal(idle(), 0)
    await e.clock.advance(1 * MIN); await escalationPass(e.deps); assert.equal(idle(), 1)
    await e.clock.advance(10 * MIN); await escalationPass(e.deps); assert.equal(idle(), 1)
    await e.clock.advance(20 * MIN); await escalationPass(e.deps); assert.equal(idle(), 2)
    await noteAdminActivity(e.deps, e.link.id)
    await e.clock.advance(29 * MIN); await escalationPass(e.deps); assert.equal(idle(), 2)
    await e.clock.advance(1 * MIN); await escalationPass(e.deps); assert.equal(idle(), 3)
    await t.release(e.link.id)
    await e.clock.advance(120 * MIN); await escalationPass(e.deps); assert.equal(idle(), 3)
  } finally { await e.tmp.cleanup() }
})

test('定时器每分钟跑一次，停止后不再跑；额外任务随同执行', async () => {
  const e = await makeEnv()
  try {
    let n = 0
    const stop = startEscalationTimer({ ...e.deps, extra: [async () => { n++ }] })
    await e.clock.advance(3 * MIN)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(n, 3)
    stop()
    await e.clock.advance(3 * MIN)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(n, 3)
  } finally { await e.tmp.cleanup() }
})
