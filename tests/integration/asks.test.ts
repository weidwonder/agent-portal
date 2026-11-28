import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createAskEngine, SYSTEM_RESTORE, SYSTEM_KEEP } from '../../src/engine/asks.js'
import { ValidationError } from '../../src/util/errors.js'
import { makeEnv, sampleRequest, settle } from '../helpers/s3Env.js'

test('AC-014 求助：对方恰收一条按模板生成的等待语，管理台事件与 events.log 出现', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    const r = await eng.create(e.link, sampleRequest())
    assert.equal(r.hold_sent, true)
    const msgs = (await e.stores.messages.readAll(e.link.id)).filter((m) => m.kind === 'hold')
    assert.equal(msgs.length, 1)
    assert.equal(msgs[0].text, '稍等，因为数据库连不上，我在请小王确认要不要重建索引。')
    assert.equal(msgs[0].client_visible, true); assert.equal(msgs[0].role, 'agent'); assert.equal(msgs[0].ask_id, r.ask_id)
    assert.ok(e.events.some((x) => x.type === 'help_new' && x.ask_id === r.ask_id))
    assert.match(await readFile(e.stores.paths.eventsLog, 'utf8'), /数据库连不上/)
    const cols = (await readFile(e.stores.paths.eventsLog, 'utf8')).trim().split('\n')[0].split(' | ')
    assert.deepEqual(cols.slice(1, 4), ['help', e.link.id, e.link.label], 'events.log 行：时间 | 类型 | 链接 | 给谁 | 一句话')
    const second = await eng.create(e.link, sampleRequest())
    assert.equal(second.hold_sent, false)
    assert.equal((await e.stores.messages.readAll(e.link.id)).filter((m) => m.kind === 'hold').length, 1)
  } finally { await e.tmp.cleanup() }
})

test('AC-016 校验失败：抛 ValidationError，不创建求助', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    await assert.rejects(eng.create(e.link, { ...sampleRequest(), questions: [] }), ValidationError)
    assert.equal((await e.stores.asks.list(e.link.id)).length, 0)
    assert.equal((await e.stores.messages.readAll(e.link.id)).length, 0)
  } finally { await e.tmp.cleanup() }
})

test('AC-014/015 等待与答复：超时返回 pending，答复唤醒并附等待期间新消息，续等不丢答复', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    const { ask_id } = await eng.create(e.link, sampleRequest())
    const ac = new AbortController()
    const p1 = eng.await(e.link, ask_id, 100_000, ac.signal)
    await settle()
    await e.clock.advance(100_000)
    assert.deepEqual(await p1, { status: 'pending' })

    await e.stores.queue.add(e.link.id, { id: 'q_1', ts: '2026-01-01T00:01:00.000Z', kind: 'chat', text: '我又补充一句', file_ids: [], deliver_reply: true, status: 'pending' })
    await e.stores.queue.add(e.link.id, { id: 'q_2', ts: '2026-01-01T00:01:01.000Z', kind: 'external_event', text: '事件', file_ids: [], deliver_reply: true, status: 'pending' })
    const p2 = eng.await(e.link, ask_id, 100_000, ac.signal)
    await settle()
    await eng.answer(ask_id, [{ index: 0, selected: ['是'], note: '尽快' }])
    const got = await p2
    assert.equal(got.status, 'answered')
    if (got.status !== 'answered') return
    assert.deepEqual(got.answers, [{ index: 0, selected: ['是'], note: '尽快' }])
    assert.deepEqual(got.client_messages.map((m) => m.text), ['我又补充一句'])
    const q = await e.stores.queue.read(e.link.id)
    assert.equal(q.find((x) => x.id === 'q_1')?.status, 'folded')
    assert.equal(q.find((x) => x.id === 'q_2')?.status, 'pending')
    assert.ok(e.events.some((x) => x.type === 'help_answered'))
    const again = await eng.await(e.link, ask_id, 0, ac.signal)
    assert.equal(again.status, 'answered')
    if (again.status === 'answered') assert.deepEqual(again.client_messages.map((m) => m.text), ['我又补充一句'])
  } finally { await e.tmp.cleanup() }
})

test('AC-015 abort 让等待返回 pending', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    const { ask_id } = await eng.create(e.link, sampleRequest())
    const ac = new AbortController()
    const p = eng.await(e.link, ask_id, 100_000, ac.signal)
    ac.abort()
    assert.deepEqual(await p, { status: 'pending' })
  } finally { await e.tmp.cleanup() }
})

test('答复校验失败：求助保持 pending；已结束的求助不可再答', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    const { ask_id } = await eng.create(e.link, sampleRequest())
    await assert.rejects(eng.answer(ask_id, [{ index: 0, selected: ['乱写'] }]), ValidationError)
    assert.equal((await e.stores.asks.get(e.link.id, ask_id))?.status, 'pending')
    await eng.answer(ask_id, [{ index: 0, selected: ['否'] }])
    await assert.rejects(eng.answer(ask_id, [{ index: 0, selected: ['是'] }]), ValidationError)
    await assert.rejects(eng.answer('ask_nope', []), /not found|不存在/)
  } finally { await e.tmp.cleanup() }
})

test('AC-015 取消：接管只取消代理求助并唤醒等待者；收回连系统求助一起取消', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    const { ask_id } = await eng.create(e.link, sampleRequest())
    const sys = await eng.createSystem(e.link, { kind: 'usage_pause', link_id: e.link.id, limit: 'daily_turns' })
    const p = eng.await(e.link, ask_id, 100_000, new AbortController().signal)
    await settle()
    await eng.cancelAll(e.link.id, 'takeover')
    assert.deepEqual(await p, { status: 'cancelled', reason: 'takeover' })
    assert.equal((await e.stores.asks.get(e.link.id, sys.id))?.status, 'pending')
    assert.ok(e.events.some((x) => x.type === 'help_cancelled' && x.ask_id === ask_id))
    await eng.cancelAll(e.link.id, 'revoked')
    const s = await e.stores.asks.get(e.link.id, sys.id)
    assert.equal(s?.status, 'cancelled'); assert.equal(s?.cancelled_reason, 'revoked')
  } finally { await e.tmp.cleanup() }
})

test('系统求助：不对对方发等待语；恢复使该项上限翻倍、清除暂停并 tick；保持暂停只关闭求助', async () => {
  const e = await makeEnv()
  try {
    const eng = createAskEngine(e.deps)
    const sys = await eng.createSystem(e.link, { kind: 'usage_pause', link_id: e.link.id, limit: 'file_size' })
    assert.equal(sys.origin, 'system'); assert.equal(sys.status, 'pending')
    assert.deepEqual(sys.questions[0].options?.map((o) => o.label), [SYSTEM_RESTORE, SYSTEM_KEEP])
    assert.equal((await e.stores.messages.readAll(e.link.id)).length, 0)
    await e.stores.links.update(e.link.id, (l) => { l.paused = { reason: 'file_size', at: 'x', ask_id: sys.id } })
    await e.stores.usage.save(e.link.id, { date: '2026-01-01', turns: 3, paused_reason: 'file_size' })
    await eng.answer(sys.id, [{ index: 0, selected: [SYSTEM_RESTORE] }])
    const l = await e.stores.links.get(e.link.id)
    assert.equal(l?.limits.file_mb, 100); assert.equal(l?.paused, undefined); assert.equal(l?.limits.disk_mb, 2048)
    assert.equal((await e.stores.usage.get(e.link.id)).paused_reason, undefined)
    assert.deepEqual(e.ticks, [e.link.id])

    const sys2 = await eng.createSystem(l!, { kind: 'usage_pause', link_id: e.link.id, limit: 'disk' })
    await e.stores.links.update(e.link.id, (x) => { x.paused = { reason: 'disk', at: 'x', ask_id: sys2.id } })
    await eng.answer(sys2.id, [{ index: 0, selected: [SYSTEM_KEEP] }])
    const l2 = await e.stores.links.get(e.link.id)
    assert.equal(l2?.paused?.reason, 'disk'); assert.equal(l2?.limits.disk_mb, 2048)
    assert.equal((await e.stores.asks.get(e.link.id, sys2.id))?.status, 'answered')
    assert.deepEqual(e.ticks, [e.link.id])
  } finally { await e.tmp.cleanup() }
})
