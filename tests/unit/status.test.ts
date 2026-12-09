import { test } from 'node:test'
import assert from 'node:assert/strict'
import { type AgentLive, deriveAgentStatus, deriveChatStatus } from '../../src/engine/status.js'
import type { AskRecord } from '../../src/types/ask.js'
import type { LinkRecord } from '../../src/types/link.js'
import type { TurnState } from '../../src/types/message.js'
import { idleTurn } from '../../src/store/turn.js'
import { sampleLink } from '../helpers/sampleLink.js'

const now = new Date('2026-01-10T12:00:00.000Z')
const ago = (h: number): string => new Date(now.getTime() - h * 3600_000).toISOString()
const pendingAsk = { id: 'a', status: 'pending', origin: 'agent' } as AskRecord
const answeredAsk = { id: 'b', status: 'answered', origin: 'agent' } as AskRecord
const running: TurnState = { ...idleTurn(), phase: 'running' }
const sending: TurnState = { ...idleTurn(), phase: 'sending' }
const noLive: AgentLive = { starting: false, queued: false }
const session = { session_name: 's1' }
const agent = (link: LinkRecord, o: { asks?: AskRecord[]; turn?: TurnState; pending?: boolean; live?: Partial<AgentLive> } = {}): string =>
  deriveAgentStatus({ link, asks: o.asks ?? [], turn: o.turn ?? idleTurn(), pending: o.pending ?? false, live: { ...noLive, ...o.live }, now })
const failures = (n: number, over: Partial<LinkRecord['agent']> = {}): Partial<LinkRecord> => ({ agent: { turns: 0, resumes: 0, running_ms: 0, start_failures: n, runner_failed: false, ...over } })

test('对话状态：链接状态直接映射准备中、准备失败、已过期、已收回；已清理按结束原因', () => {
  for (const s of ['preparing', 'prepare_failed', 'expired', 'revoked'] as const) assert.equal(deriveChatStatus(sampleLink({ status: s }), now), s)
  assert.equal(deriveChatStatus(sampleLink({ status: 'cleaned', ended_reason: 'revoked' }), now), 'revoked')
  assert.equal(deriveChatStatus(sampleLink({ status: 'cleaned', ended_reason: 'expired' }), now), 'expired')
})

test('对话状态：对方从未打开 → 等待对方打开，与代理在做什么无关', () => {
  assert.equal(deriveChatStatus(sampleLink(), now), 'wait')
  assert.equal(deriveChatStatus(sampleLink({ ...failures(2), paused: { reason: 'disk', at: ago(1), ask_id: 'a' } }), now), 'wait')
})

test('对话状态：最后活动在 done_after_hours 内 → 对话中，超过 → 已完成；取消息时间与最后来访的较晚者', () => {
  const link = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(30) } })
  assert.equal(deriveChatStatus(link, now, { last_message_at: ago(2) }), 'talk')
  assert.equal(deriveChatStatus(link, now, { last_message_at: ago(30) }), 'done')
  assert.equal(deriveChatStatus(link, now), 'done')
  const fresh = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(1) } })
  assert.equal(deriveChatStatus(fresh, now, { last_message_at: ago(50) }), 'talk')
})

test('对话状态：done_after_hours 可配，边界含等于；已完成只是展示，链接记录不被改动', () => {
  const link = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(5) } })
  assert.equal(deriveChatStatus(link, now, { done_after_hours: 5 }), 'talk')
  assert.equal(deriveChatStatus(link, now, { done_after_hours: 4 }), 'done')
  const old = sampleLink({ client: { ips_seen: [], first_seen: ago(100), last_seen: ago(48) } })
  const before = JSON.stringify(old)
  assert.equal(deriveChatStatus(old, now), 'done')
  assert.equal(deriveChatStatus(old, now, { last_message_at: ago(0.1) }), 'talk')
  assert.equal(JSON.stringify(old), before)
})

test('代理状态：准备中、准备失败为未启动；已过期、已收回、已清理为已停止', () => {
  for (const s of ['preparing', 'prepare_failed'] as const) assert.equal(agent(sampleLink({ status: s })), 'not_started')
  for (const s of ['expired', 'revoked', 'cleaned'] as const) assert.equal(agent(sampleLink({ status: s, ...failures(1, { runner_failed: true }) }), { turn: running }), 'stopped')
})

test('代理状态：顺序即优先级——没起来 > 已暂停 > 等管理员回答 > 已接管 > 待接管 > 排队中 > 重试中 > 启动中 > 干活中', () => {
  const paused = { paused: { reason: 'daily_turns' as const, at: ago(1), ask_id: 'a' } }
  assert.equal(agent(sampleLink({ ...failures(3, { runner_failed: true }), ...paused, mode: 'manual' }), { asks: [pendingAsk], turn: running }), 'failed')
  assert.equal(agent(sampleLink({ ...paused }), { asks: [pendingAsk], turn: running }), 'paused', '暂停的系统求助不再显示成等管理员回答')
  assert.equal(agent(sampleLink({ mode: 'takeover_pending' }), { asks: [pendingAsk], turn: running }), 'help')
  assert.equal(agent(sampleLink({ mode: 'manual' }), { turn: running, pending: true }), 'manual')
  assert.equal(agent(sampleLink({ mode: 'takeover_pending', ...failures(1) }), { turn: running, pending: true, live: { retry_at: now.getTime() + 5000 } }), 'takeover_pending', '待接管优先于干活中与重试中')
  assert.equal(agent(sampleLink({ ...failures(1) }), { pending: true, live: { queued: true } }), 'queued', '重试时间已到、等名额：排队中，不是重试中（即将重试）')
  assert.equal(agent(sampleLink({ ...failures(1) }), { pending: true, live: { queued: true, retry_at: now.getTime() - 1 } }), 'queued')
  assert.equal(agent(sampleLink(), { pending: true, live: { queued: true } }), 'queued')
  assert.equal(agent(sampleLink(), { turn: sending, pending: true }), 'starting')
  assert.equal(agent(sampleLink(), { turn: running, pending: true }), 'working', '在跑时队列里的新消息不让它变回启动中')
  assert.equal(agent(sampleLink(), { asks: [answeredAsk] }), 'not_started')
})

test('代理状态：重试中只在这一轮空闲、不在起会话、有待发消息、下次时间未到或已不可知时成立', () => {
  const link = sampleLink({ ...failures(2, session) })
  assert.equal(agent(link, { pending: true, live: { retry_at: now.getTime() + 1 } }), 'retry')
  assert.equal(agent(link, { pending: true }), 'retry', '门户重启后下次时间不可知：仍是重试中（即将重试）')
  assert.equal(agent(link, { pending: true, live: { retry_at: now.getTime() } }), 'starting', '到时间了：按启动中显示')
  assert.equal(agent(link, { pending: true, live: { starting: true, retry_at: now.getTime() + 1 } }), 'starting', '正在起会话')
  assert.equal(agent(link, { turn: sending, pending: true }), 'starting', '重试次数大于 0 本身不算重试中')
  assert.equal(agent(link, { turn: running }), 'working')
  assert.equal(agent(link, { live: { retry_at: now.getTime() + 1 } }), 'idle', '没有待发消息就不是重试中')
})

test('代理状态：启动中、空闲、未启动', () => {
  assert.equal(agent(sampleLink(), { live: { starting: true } }), 'starting')
  assert.equal(agent(sampleLink(), { pending: true }), 'starting', '有待交给代理的消息')
  assert.equal(agent(sampleLink({ agent: { turns: 1, resumes: 0, running_ms: 0, start_failures: 0, runner_failed: false, session_name: 's1' } })), 'idle')
  assert.equal(agent(sampleLink()), 'not_started')
})
