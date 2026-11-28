import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deriveDisplayStatus } from '../../src/engine/status.js'
import type { AskRecord } from '../../src/types/ask.js'
import type { TurnState } from '../../src/types/message.js'
import { idleTurn } from '../../src/store/turn.js'
import { sampleLink } from '../helpers/sampleLink.js'

const now = new Date('2026-01-10T12:00:00.000Z')
const ago = (h: number): string => new Date(now.getTime() - h * 3600_000).toISOString()
const pendingAsk = { id: 'a', status: 'pending' } as AskRecord
const answeredAsk = { id: 'b', status: 'answered' } as AskRecord
const running: TurnState = { ...idleTurn(), phase: 'running' }

test('链接状态直接映射：准备中、准备失败、已过期、已收回', () => {
  for (const s of ['preparing', 'prepare_failed', 'expired', 'revoked'] as const) {
    assert.equal(deriveDisplayStatus(sampleLink({ status: s }), [pendingAsk], running, now), s)
  }
})

test('暂停或有待答求助 → help，优先于回合在跑', () => {
  assert.equal(deriveDisplayStatus(sampleLink({ paused: { reason: 'disk', at: ago(1), ask_id: 'a' } }), [], running, now), 'help')
  assert.equal(deriveDisplayStatus(sampleLink(), [pendingAsk], running, now), 'help')
  assert.equal(deriveDisplayStatus(sampleLink(), [answeredAsk], idleTurn(), now), 'wait')
})

test('回合 sending / running → work；idle 不是', () => {
  assert.equal(deriveDisplayStatus(sampleLink(), [], { ...idleTurn(), phase: 'sending' }, now), 'work')
  assert.equal(deriveDisplayStatus(sampleLink(), [], running, now), 'work')
})

test('对方从未打开 → wait', () => {
  assert.equal(deriveDisplayStatus(sampleLink(), [], idleTurn(), now), 'wait')
})

test('最后活动在 done_after_hours 内 → talk，超过 → done；取消息时间与最后来访的较晚者', () => {
  const link = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(30) } })
  assert.equal(deriveDisplayStatus(link, [], idleTurn(), now, { last_message_at: ago(2) }), 'talk')
  assert.equal(deriveDisplayStatus(link, [], idleTurn(), now, { last_message_at: ago(30) }), 'done')
  assert.equal(deriveDisplayStatus(link, [], idleTurn(), now), 'done')
  const fresh = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(1) } })
  assert.equal(deriveDisplayStatus(fresh, [], idleTurn(), now, { last_message_at: ago(50) }), 'talk')
})

test('done_after_hours 可配，边界含等于', () => {
  const link = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(5) } })
  assert.equal(deriveDisplayStatus(link, [], idleTurn(), now, { done_after_hours: 5 }), 'talk')
  assert.equal(deriveDisplayStatus(link, [], idleTurn(), now, { done_after_hours: 4 }), 'done')
})

test('已完成只是展示：同一链接对方再发话后回到 talk，链接记录不被改动', () => {
  const link = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(48) } })
  const before = JSON.stringify(link)
  assert.equal(deriveDisplayStatus(link, [], idleTurn(), now), 'done')
  assert.equal(deriveDisplayStatus(link, [], idleTurn(), now, { last_message_at: ago(0.1) }), 'talk')
  assert.equal(JSON.stringify(link), before)
})
