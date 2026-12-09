import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { renderT13 } from '../../src/guard/texts.js'
import { createDwcRunner } from '../../src/runner/dwc.js'
import { retryRunner, recoverActiveLinks } from '../../src/engine/lifecycle.js'
import type { MessageRecord, QueueItem } from '../../src/types/message.js'
import type { LinkRecord } from '../../src/types/link.js'
import { makeWorld, type World } from './turn-harness.js'

// 对方可见固定文字（eng-spec §3.6）：测试里写死字面量，不引用实现里的常量。
const T08 = '现在咨询的人比较多，请稍等片刻'
const T09 = '这个链接暂时需要管理员处理，我已通知他，请稍候'
const T12 = '稍等，我这边处理一下'
const T07 = '稍等，这条回复我需要重新整理一下'

async function withWorld(fn: (w: World) => Promise<void>, opts?: Parameters<typeof makeWorld>[0]): Promise<void> {
  const w = await makeWorld(opts)
  try { await fn(w) } finally { await w.cleanup() }
}
const visibleAgent = async (w: World, id: string): Promise<MessageRecord[]> =>
  (await w.stores.messages.readAll(id)).filter((m) => m.role === 'agent' && m.client_visible)
const say = async (w: World, id: string, text: string): Promise<void> => { await w.enqueue(id, text); await w.engine.onClientMessage(id) }

test('首条消息才起会话：任务书含通用说明、场景说明与带暗号的首条消息；选定席位；回复按回合交付', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('你好，我来帮你', { afterMs: 3000 })
  assert.equal(w.startCalls, 0)
  await say(w, id, '我想加导出')
  assert.equal(w.startCalls, 1)
  const spec = w.runner.received[0].spec!
  assert.ok(spec.task_text.includes('PREAMBLE abc123') && spec.task_text.includes('INSTRUCTION') && spec.task_text.includes('[对方·abc123'))
  assert.ok(spec.task_text.indexOf('INSTRUCTION') < spec.task_text.indexOf('[对方·'))
  assert.equal(spec.seat, 'seatA')
  assert.equal(await readFile(spec.task_file, 'utf8'), spec.task_text, 'task_file 是任务书的落盘副本')
  assert.equal((await w.stores.turn.get(id)).phase, 'running')
  assert.equal((await w.stores.queue.read(id))[0].status, 'sent')
  assert.equal((await visibleAgent(w, id)).length, 0, '回合没结束，不交付')
  await w.drive(id, 3)
  const replies = await visibleAgent(w, id)
  assert.equal(replies.length, 1)
  assert.equal(replies[0].text, '你好，我来帮你'); assert.equal(replies[0].turn, 1); assert.equal(replies[0].takeover, false)
  assert.equal((await w.stores.queue.read(id))[0].status, 'done')
  const link = await w.link(id)
  assert.equal(link.agent.session_name, 'fake-1'); assert.equal(link.seat, 'seatA'); assert.equal(link.agent.turns, 1)
  assert.ok(link.agent.running_ms >= 3000)
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'idle'); assert.equal(t.delivered_round, 1)
  assert.ok(w.events.some((e) => e.type === 'message' && e.link_id === id))
}))

test('回合在跑时连发 3 条：只入队，本轮结束后合并成一条发出，顺序与内容完整（AC-008）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一轮', { afterMs: 5000 })
  await say(w, id, '开头')
  await w.clock.advance(1000)
  await say(w, id, '甲'); await say(w, id, '乙'); await say(w, id, '丙')
  assert.equal(w.sendCalls, 0, '回合在跑时不得调用 send')
  await w.drive(id, 5)
  assert.equal(w.sendCalls, 1)
  const sent = w.runner.received.filter((r) => r.kind === 'send')
  assert.equal(sent.length, 1)
  const text = sent[0].text
  assert.ok(text.indexOf('甲') < text.indexOf('乙') && text.indexOf('乙') < text.indexOf('丙'))
  assert.equal(text.split('\n\n').length, 3, '三条之间以空行分隔')
  assert.equal(text.includes('开头'), false)
  const q = await w.stores.queue.read(id)
  assert.deepEqual(q.map((x) => x.status), ['done', 'done', 'done', 'done'])
  assert.equal(q[1].batch_id, q[3].batch_id)
  assert.equal((await visibleAgent(w, id)).length, 2)
}))

test('send 丢失：20 秒后重发一次且带批次号，每条最终恰好被处理一次（AC-008）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '先起会话'); await w.drive(id, 1)
  const before = w.sendCalls
  w.runner.dropNextSend()
  await say(w, id, '会丢的消息')
  assert.equal(w.sendCalls, before + 1)
  assert.equal((await w.stores.turn.get(id)).phase, 'sending')
  await w.drive(id, 20)
  assert.equal(w.sendCalls, before + 1, '20 秒内不重发')
  await w.drive(id, 2)
  assert.equal(w.sendCalls, before + 2)
  const resent = w.runner.received.filter((r) => r.kind === 'send').at(-1)!
  assert.match(resent.text, /^\[批次 b_[0-9a-f]{8}\] /)
  assert.ok(resent.text.includes('会丢的消息'))
  await w.drive(id, 2)
  assert.equal((await visibleAgent(w, id)).length, 2, '回复只交付一次')
  assert.equal((await w.stores.queue.read(id)).at(-1)!.status, 'done')
}))

test('send 二次丢失：告警 send_unverified，runner_failed，条目保持 sent；重试后恢复', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '先起会话'); await w.drive(id, 1)
  w.runner.dropNextSend()
  await say(w, id, '会丢两次')
  w.runner.dropNextSend()
  await w.drive(id, 21)
  assert.equal(w.runner.received.filter((r) => r.kind === 'send' && r.dropped).length, 2)
  await w.drive(id, 21)
  const link = await w.link(id)
  assert.equal(link.agent.runner_failed, true)
  assert.equal((await w.stores.turn.get(id)).blocked, 'runner_failed')
  assert.equal((await w.stores.queue.read(id)).at(-1)!.status, 'sent')
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'send_unverified' && e.link_id === id))
  assert.match(await readFile(w.stores.paths.eventsLog, 'utf8'), /send_unverified/)
  await w.drive(id, 60)
  assert.equal(w.runner.received.filter((r) => r.kind === 'send').length, 2, '失败后不自动重发')
  await retryRunner({ stores: w.stores, engine: w.engine }, id)
  await w.drive(id, 2)
  assert.equal((await w.link(id)).agent.runner_failed, false)
  assert.equal((await w.stores.queue.read(id)).at(-1)!.status, 'done')
  assert.equal((await visibleAgent(w, id)).at(-1)!.turn, 2)
}))

test('起会话失败：按 5 秒、30 秒、2 分钟退避重试，第三次重试仍失败前都不放弃（AC-009）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.failStart(3)
  await say(w, id, '你好')
  assert.equal(w.startCalls, 1)
  await w.drive(id, 4); assert.equal(w.startCalls, 1)
  await w.drive(id, 1); assert.equal(w.startCalls, 2)
  await w.drive(id, 29); assert.equal(w.startCalls, 2)
  await w.drive(id, 1); assert.equal(w.startCalls, 3)
  await w.drive(id, 119); assert.equal(w.startCalls, 3)
  await w.drive(id, 1); assert.equal(w.startCalls, 4)
  const link = await w.link(id)
  assert.equal(link.agent.runner_failed, false); assert.equal(link.agent.session_name, 'fake-1'); assert.equal(link.agent.start_failures, 0)
  await w.drive(id, 2)
  assert.equal((await visibleAgent(w, id)).map((m) => m.text).includes(T12), false)
}))

test('起会话连续失败：三次重试用尽后 runner_failed、events.log 一行、对方收到一次 T12，消息仍在队列；重试后恢复（AC-009）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.failStart(4)
  await say(w, id, '你好')
  await w.drive(id, 5); await w.drive(id, 30); await w.drive(id, 120)
  assert.equal(w.startCalls, 4)
  const link = await w.link(id)
  assert.equal(link.agent.runner_failed, true)
  assert.equal((await w.stores.queue.read(id))[0].status, 'pending')
  const t12 = (await visibleAgent(w, id)).filter((m) => m.text === T12)
  assert.equal(t12.length, 1)
  const log = (await readFile(w.stores.paths.eventsLog, 'utf8')).split('\n').filter((l) => l.includes('runner_failed'))
  assert.equal(log.length, 1)
  await w.drive(id, 600)
  assert.equal(w.startCalls, 4, '重启后与失败后都不自动重试')
  await retryRunner({ stores: w.stores, engine: w.engine }, id)
  assert.equal(w.startCalls, 5)
  await w.drive(id, 2)
  assert.equal((await w.stores.queue.read(id))[0].status, 'done')
  assert.equal((await visibleAgent(w, id)).filter((m) => m.text === T12).length, 1)
}))

test('RunnerRefused 不重试，直接 runner_failed（fail-closed）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.refuse('confine_unavailable')
  await say(w, id, '你好')
  assert.equal(w.startCalls, 1)
  assert.equal((await w.link(id)).agent.runner_failed, true)
  await w.drive(id, 300)
  assert.equal(w.startCalls, 1)
  assert.equal((await visibleAgent(w, id)).filter((m) => m.text === T12).length, 1)
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'runner_failed'))
}))

test('选不出席位：告警 no_seat，按起会话失败重试；有席位后启动并记下席位', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.seatResult.value = null
  await say(w, id, '你好')
  assert.equal(w.startCalls, 0)
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'no_seat'))
  assert.equal((await w.link(id)).agent.start_failures, 1)
  w.seatResult.value = 'seatB'
  await w.drive(id, 5)
  assert.equal(w.startCalls, 1)
  assert.equal((await w.link(id)).seat, 'seatB')
  assert.equal(w.runner.received[0].spec!.seat, 'seatB')
}))

test('完成过回合后续聊沿用已选席位：不再选座', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '一'); await w.drive(id, 1)
  w.seatResult.value = null
  await say(w, id, '二'); await w.drive(id, 1)
  assert.equal(w.startCalls, 1); assert.equal(w.sendCalls, 1)
  assert.ok(!w.events.some((e) => e.type === 'alert' && e.code === 'no_seat'))
}))

test('回合去重：本会话已交付的回合号不会再次交付，也不把本批条目当完成吞掉；告警，管理员重试后本批照常得到回复（AC-007）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '你好'); await w.drive(id, 1)
  assert.equal((await visibleAgent(w, id)).length, 1)
  const item = await w.enqueue(id, '重复处理')
  await w.stores.queue.update(id, item.id, (q) => { q.status = 'sent'; q.batch_id = 'b_x' })
  // 起算号 0（取结果出错）而会话报告的仍是已交付的第 1 回合
  await w.stores.turn.save(id, { phase: 'running', batch_id: 'b_x', item_ids: [item.id], deliver_reply: true, round_before: 0, sent_at: w.clock.now().toISOString(), resend_done: false, delivered_round: 1, delivered_session: 'fake-1' })
  await w.engine.tick(id)
  assert.equal((await visibleAgent(w, id)).length, 1, 'round 1 已交付过，不重复')
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'sent', '本批没得到回复，不能置 done')
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'sending', '退回核验与补发'); assert.equal(t.round_before, 1, '起算号取会话报告的回合号，之后只认新回合')
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'round_already_delivered' && e.link_id === id))
  assert.ok((await w.stores.events.read(id)).some((e) => e.kind === 'alert:round_already_delivered'))
  await w.engine.tick(id)
  assert.equal(w.events.filter((e) => e.type === 'alert' && e.code === 'round_already_delivered').length, 1, '只告警一次')
  // 核验期满补发本批，会话跑起新回合，本批得到回复
  w.runner.reply('第二回合回复')
  await w.drive(id, 22)
  assert.ok(w.runner.received.some((r) => r.kind === 'send' && r.text.startsWith('[批次 b_x]')))
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text).slice(1), ['第二回合回复'])
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'done')
}))

test('已交付回合的结果、补发后会话仍不跑新回合：告警 send_unverified、置 runner_failed，管理员可重试', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '你好'); await w.drive(id, 1)
  const item = await w.enqueue(id, '重复处理')
  await w.stores.queue.update(id, item.id, (q) => { q.status = 'sent'; q.batch_id = 'b_x' })
  await w.stores.turn.save(id, { phase: 'running', batch_id: 'b_x', item_ids: [item.id], deliver_reply: true, round_before: 0, sent_at: w.clock.now().toISOString(), resend_done: false, delivered_round: 1, delivered_session: 'fake-1' })
  w.runner.dropNextSend()
  await w.engine.tick(id); await w.drive(id, 21)
  w.runner.dropNextSend()
  await w.drive(id, 21)
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'send_unverified' && e.link_id === id))
  assert.equal((await w.link(id)).agent.runner_failed, true, '管理台出现「重试」')
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'sent')
  assert.equal((await visibleAgent(w, id)).length, 1)
}))

test('已交付回合的结果但该回合在本次发话之后才结束（回合号等于已交付号，已交付号记错了会话）：按本批回复交付并告警', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('本批的回复', { afterMs: 5000 })
  await say(w, id, '你好')
  // 已交付号被记成本会话的第 1 回合（如旧 turn.json 判定失误）；会话为本批跑完的也是第 1 回合，结束时间晚于发话
  const running = await w.stores.turn.get(id)
  await w.stores.turn.save(id, { ...running, round_before: 0, delivered_round: 1, delivered_session: 'fake-1' })
  const poll = w.runner.poll.bind(w.runner)
  w.runner.poll = async (r) => { const s = await poll(r); return s.state === 'idle' ? { ...s, ended_at: Math.floor(w.clock.now().getTime() / 1000) } : s }
  await w.drive(id, 6)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['本批的回复'])
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'round_already_delivered'))
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'idle'); assert.equal(t.delivered_round, 1); assert.equal(t.delivered_session, 'fake-1')
}))

test('发话前取结果出错（round 为 0）：起算号取本会话已交付号，会话报告的上一回合不被当成本批回复、也不告警', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('回复1'); await say(w, id, '问1'); await w.drive(id, 1)
  w.runner.failPoll(1)
  w.runner.reply('回复2', { afterMs: 3000 })
  await say(w, id, '问2')
  assert.equal((await w.stores.turn.get(id)).round_before, 1)
  await w.drive(id, 4)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['回复1', '回复2'])
  assert.ok(!w.events.some((e) => e.type === 'alert' && e.code === 'round_already_delivered'))
}))

test('回合中会话失败退回空闲：已交付进度连同会话名保留', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('回复1'); await say(w, id, '问1'); await w.drive(id, 1)
  w.runner.reply('回复2', { afterMs: 10_000 })
  await say(w, id, '问2')
  w.runner.failRunning('崩了'); await w.drive(id, 1)
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'idle'); assert.equal(t.delivered_round, 1); assert.equal(t.delivered_session, 'fake-1')
}))

test('重启恢复：回合在跑时换一个引擎实例，同一数据目录继续，完成后只交付一次、不重复起会话（AC-010）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('做完了', { afterMs: 10_000 })
  await say(w, id, '你好')
  assert.equal((await w.stores.turn.get(id)).phase, 'running')
  const fresh = w.rebuild()
  await w.clock.advance(10_000)
  await recoverActiveLinks({ stores: w.stores, engine: fresh })
  assert.equal(w.startCalls, 1)
  const replies = await visibleAgent(w, id)
  assert.equal(replies.length, 1); assert.equal(replies[0].text, '做完了')
  await w.rebuild().tick(id)
  assert.equal((await visibleAgent(w, id)).length, 1)
}))

test('重启恢复：sending 且发送丢失的批次，新实例核对后重发一次（AC-010）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '先起会话'); await w.drive(id, 1)
  w.runner.dropNextSend()
  await say(w, id, '丢在重启前')
  const sendsBefore = w.sendCalls
  w.rebuild()
  await w.clock.advance(21_000)
  await recoverActiveLinks({ stores: w.stores, engine: w.engine })
  assert.equal(w.sendCalls, sendsBefore + 1)
  await w.drive(id, 1)
  assert.equal((await visibleAgent(w, id)).length, 2)
}))

test('重启恢复：已失败的链接不自动重试', async () => withWorld(async (w) => {
  const { id } = await w.addLink({ agent: { turns: 0, resumes: 0, running_ms: 0, start_failures: 4, runner_failed: true } })
  await w.enqueue(id, '等着')
  await recoverActiveLinks({ stores: w.stores, engine: w.engine })
  assert.equal(w.startCalls, 0)
}))

test('隔天用同一令牌续聊进入同一会话名，存档 seq 连续（AC-010）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '第一天'); await w.drive(id, 1)
  await w.clock.advance(24 * 3600_000)
  await say(w, id, '第二天'); await w.drive(id, 1)
  assert.equal(w.startCalls, 1); assert.equal(w.sendCalls, 1)
  const link = await w.link(id)
  assert.equal(link.agent.session_name, 'fake-1'); assert.equal(link.agent.resumes, 1); assert.equal(link.agent.turns, 2)
  const seqs = (await w.stores.messages.readAll(id)).map((m) => m.seq)
  assert.deepEqual(seqs, seqs.map((_, i) => i + 1))
}))

test('并发上限：达到上限时新的首条消息排队，对方收到 T08（一次），队列腾出后自动启动（AC-037）', async () => withWorld(async (w) => {
  const a = await w.addLink(); const b = await w.addLink()
  w.runner.reply('A 完成', { afterMs: 5000 })
  await say(w, a.id, 'A 的消息')
  assert.equal(w.startCalls, 1)
  await say(w, b.id, 'B 的消息'); await w.engine.onClientMessage(b.id)
  assert.equal(w.startCalls, 1, 'B 不得启动')
  assert.equal(w.engine.queuedCount(), 1)
  assert.equal((await visibleAgent(w, b.id)).filter((m) => m.text === T08).length, 1)
  assert.equal((await w.stores.queue.read(b.id))[0].status, 'pending')
  await w.drive(a.id, 5); await w.engine.whenIdle()
  assert.equal(w.startCalls, 2, 'A 结束后 B 自动启动')
  await w.drive(b.id, 1)
  assert.equal(w.engine.queuedCount(), 0)
  assert.equal((await w.stores.queue.read(b.id))[0].status, 'done')
}, { maxActive: 1 }))

test('并发上限为空（默认）时多个链接并行', async () => withWorld(async (w) => {
  const a = await w.addLink(); const b = await w.addLink()
  w.runner.reply('x', { afterMs: 5000 }).reply('y', { afterMs: 5000 })
  await say(w, a.id, '1'); await say(w, b.id, '2')
  assert.equal(w.startCalls, 2); assert.equal(w.engine.queuedCount(), 0)
}))

test('暂停：不起新回合，对方发话得 T09（每次暂停一次）并存档入队；解除暂停后恢复调度', async () => withWorld(async (w) => {
  const { id } = await w.addLink({ paused: { reason: 'disk', at: '2026-01-01T00:00:00.000Z', ask_id: 'ask_1' } })
  await say(w, id, '你好'); await w.engine.onClientMessage(id)
  assert.equal(w.startCalls, 0)
  assert.equal((await visibleAgent(w, id)).filter((m) => m.text === T09).length, 1)
  assert.equal((await w.stores.queue.read(id))[0].status, 'pending')
  await w.stores.links.update(id, (l) => { delete l.paused })
  await w.engine.tick(id)
  assert.equal(w.startCalls, 1)
}))

test('暂停不打断在跑的回合：回复照常交付', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('跑完', { afterMs: 5000 })
  await say(w, id, '你好')
  await w.stores.links.update(id, (l) => { l.paused = { reason: 'file_size', at: w.clock.now().toISOString(), ask_id: 'ask_1' } })
  await w.drive(id, 5)
  assert.equal((await visibleAgent(w, id)).length, 1)
  await say(w, id, '再来')
  assert.equal(w.sendCalls, 0, '暂停期间不再起回合')
}))

test('回合结束后用量超限：当日回合数用尽即暂停并建系统求助，下一条消息不发出（AC-048）', async () => withWorld(async (w) => {
  const { id } = await w.addLink({ limits: { daily_turns: 1, disk_mb: 2048, file_mb: 50, exchange_mb: 500 } })
  await say(w, id, '一'); await w.drive(id, 1)
  const link = await w.link(id)
  assert.equal(link.paused?.reason, 'daily_turns')
  assert.equal((await w.stores.asks.list(id))[0].origin, 'system')
  await say(w, id, '二'); await w.engine.onClientMessage(id)
  assert.equal(w.sendCalls, 0)
  assert.equal((await visibleAgent(w, id)).filter((m) => m.text === T09).length, 1)
}))

test('接管等待：回合回复交付后转 manual，未发条目移出调度（标 folded、批次 takeover）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('回复', { afterMs: 5000 })
  await say(w, id, '你好')
  await w.stores.links.update(id, (l) => { l.mode = 'takeover_pending' })
  const late = await w.enqueue(id, '接管等待期间到达')
  await w.drive(id, 5)
  assert.equal((await w.link(id)).mode, 'manual')
  assert.equal((await visibleAgent(w, id)).length, 1, '本回合回复照常交付')
  const q = (await w.stores.queue.read(id)).find((x) => x.id === late.id)!
  assert.equal(q.status, 'folded'); assert.equal(q.batch_id, 'takeover')
  await w.engine.tick(id)
  assert.equal(w.sendCalls, 0)
}))

test('mode=manual：有 pending 也不发送', async () => withWorld(async (w) => {
  const { id } = await w.addLink({ mode: 'manual' })
  await say(w, id, '接管中')
  assert.equal(w.startCalls, 0)
}))

test('出站脱敏：交付的是脱敏后的文本', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('泄露了 TTTT')
  w.scanner.fn = (t) => (t.includes('TTTT') ? T07 : t)
  await say(w, id, '你好'); await w.drive(id, 1)
  const replies = await visibleAgent(w, id)
  assert.deepEqual(replies.map((m) => m.text), [T07])
}))

test('重启窗口：回复已写入存档但回合进度没记上时，重进不重复交付同一回合的回复', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一回合回复', { afterMs: 5_000 })
  await say(w, id, '你好')
  // 模拟崩溃前已把第 1 回合的回复写进存档
  await w.stores.messages.append(id, { role: 'agent', kind: 'chat', text: '第一回合回复', file_ids: [], client_visible: true, takeover: false, turn: 1, session: 'fake-1' })
  await w.drive(id, 10)
  const replies = (await visibleAgent(w, id)).filter((m) => m.text === '第一回合回复')
  assert.equal(replies.length, 1)
  assert.equal((await w.stores.turn.get(id)).delivered_round, 1, '进度照常记上')
}))

test('仅同步（deliver_reply=false）：回复只存档，对方不可见', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('已收到同步')
  await w.enqueue(id, '接管期间的往来', { kind: 'sync', deliver_reply: false })
  await w.engine.tick(id); await w.drive(id, 1)
  assert.equal((await visibleAgent(w, id)).length, 0)
  const archived = (await w.stores.messages.readAll(id)).filter((m) => m.role === 'agent')
  assert.equal(archived.length, 1); assert.equal(archived[0].client_visible, false); assert.equal(archived[0].text, '已收到同步')
}))

test('回复超过 64 KB：全文存为发给对方的文件，消息里只放开头部分', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  const big = '甲'.repeat(30_000) // 90000 字节
  w.runner.reply(big)
  await say(w, id, '你好'); await w.drive(id, 1)
  const [m] = await visibleAgent(w, id)
  assert.ok(Buffer.byteLength(m.text) < 64 * 1024)
  assert.ok(m.text.startsWith('甲'.repeat(2000) + '\n\n'), '开头部分原样保留')
  assert.equal(m.text, '甲'.repeat(2000) + '\n\n' + renderT13({ chars: 30_000, file: 'reply-1.md' }), '末尾说明含总字数与附件名')
  assert.match(m.text, /30000/); assert.match(m.text, /reply-1\.md/)
  assert.equal(m.file_ids.length, 1)
  const rec = (await w.stores.files.list(id)).find((f) => f.id === m.file_ids[0])!
  assert.equal(rec.direction, 'agent_to_client'); assert.equal(rec.bytes, Buffer.byteLength(big))
  assert.equal(await readFile(w.stores.files.bodyPath(id, rec), 'utf8'), big)
}))

test('回合超时：告警一次，不杀会话', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('很慢', { afterMs: 10 * 60_000 })
  await say(w, id, '你好')
  await w.drive(id, 59)
  assert.ok(!w.events.some((e) => e.type === 'alert' && e.code === 'turn_timeout'))
  await w.drive(id, 3)
  await w.drive(id, 60)
  assert.equal(w.events.filter((e) => e.type === 'alert' && e.code === 'turn_timeout').length, 1)
  assert.equal((await w.runner.poll({ kind: 'fake', name: 'fake-1' })).state, 'running')
}, { turnMinutes: 1 }))

test('场景级回合时限覆盖全局：全局 30 分钟、场景 1 分钟，1 分钟后告警', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('很慢', { afterMs: 10 * 60_000 })
  await say(w, id, '你好')
  await w.drive(id, 59)
  assert.ok(!w.events.some((e) => e.type === 'alert' && e.code === 'turn_timeout'))
  await w.drive(id, 3)
  assert.equal(w.events.filter((e) => e.type === 'alert' && e.code === 'turn_timeout').length, 1)
}, { turnMinutes: 30, scenarioTurnMinutes: 1 }))

test('会话启动即失败（failed_to_start、未拿到会话 id）：重试重新起会话，而不是向失败的会话续聊（端测发现）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.failToStart(1)
  await say(w, id, '你好')
  assert.equal(w.startCalls, 1)
  await w.engine.tick(id)
  assert.equal((await w.link(id)).agent.start_failures, 1)
  await w.drive(id, 6)
  assert.equal(w.startCalls, 2, '第二次是新起会话')
  assert.equal(w.runner.received.filter((r) => r.kind === 'send').length, 0, '没有向启动失败的会话续聊')
  const link = await w.link(id)
  assert.equal(link.agent.session_name, 'fake-2'); assert.equal(link.agent.runner_failed, false)
}))

const LIMIT = "You've hit your 5-hour limit · resets 1:40am (America/New_York)"

test('首个回合前会话失败（failed，非 failed_to_start）：每次重试都丢弃会话名重新选座；用尽后管理员重试同样按当时选座新起会话', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.failSessions(4, LIMIT)
  await say(w, id, '你好')
  await w.drive(id, 200)
  const failed = await w.link(id)
  assert.equal(failed.agent.runner_failed, true, '4 次都失败，重试用尽')
  assert.equal(w.startCalls, 4, '每次重试都新起会话'); assert.equal(w.sendCalls, 0, '没有向失败的会话续聊')
  assert.equal(failed.agent.session_name, undefined, '失败的会话名已丢弃'); assert.equal(failed.seat, undefined, '失败会话的席位已丢弃')
  w.seatResult.value = 'seatB'
  w.runner.reply('好的', { afterMs: 1000 })
  await retryRunner({ stores: w.stores, engine: w.engine }, id)
  assert.equal(w.startCalls, 5); assert.equal(w.sendCalls, 0)
  assert.equal(w.runner.received.filter((r) => r.kind === 'start').at(-1)!.spec!.seat, 'seatB', '管理员重试按当时选座')
  await w.drive(id, 2)
  const link = await w.link(id)
  assert.equal(link.seat, 'seatB'); assert.equal(link.agent.session_name, 'fake-5'); assert.equal(link.agent.turns, 1)
  assert.equal((await visibleAgent(w, id)).at(-1)!.text, '好的')
}))

test('首个回合中取结果本身出错（会话可能仍在跑）：不丢会话名、不新起会话', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('慢回复', { afterMs: 60_000 })
  await say(w, id, '你好')
  w.runner.failPoll(1)
  await w.engine.tick(id)
  assert.equal((await w.link(id)).agent.start_failures, 1)
  w.seatResult.value = 'seatB'
  await w.drive(id, 8)
  assert.equal(w.startCalls, 1, '没有并行起第二个会话')
  const link = await w.link(id)
  assert.equal(link.agent.session_name, 'fake-1'); assert.equal(link.seat, 'seatA')
}))

test('完成过回合的会话失败：重试在原席位续聊原会话，不重新选座（换席位会丢上下文）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一轮', { afterMs: 1000 })
  await say(w, id, '开头')
  await w.drive(id, 2)
  assert.equal((await w.link(id)).agent.turns, 1)
  w.runner.reply('不会交付', { afterMs: 60_000 })
  await say(w, id, '第二句')
  w.runner.failRunning(LIMIT)
  w.seatResult.value = 'seatB'
  await w.drive(id, 10)
  assert.equal(w.startCalls, 1, '不新起会话'); assert.equal(w.sendCalls, 2, '第二句一次、重试续聊一次')
  const link = await w.link(id)
  assert.equal(link.seat, 'seatA'); assert.equal(link.agent.session_name, 'fake-1')
}))

test('会话在回合中消失：条目回到 pending，回合回到 idle，按失败计数重试', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('不会交付', { afterMs: 60_000 })
  await say(w, id, '你好')
  w.runner.crash()
  await w.engine.tick(id)
  assert.equal((await w.stores.queue.read(id))[0].status, 'pending')
  assert.equal((await w.stores.turn.get(id)).phase, 'idle')
  const link = await w.link(id)
  assert.equal(link.agent.start_failures, 1)
  assert.equal(link.agent.session_name, undefined, '从未完成过回合的会话消失（gone）：丢弃会话名'); assert.equal(link.seat, undefined)
  assert.equal((await visibleAgent(w, id)).length, 0)
  assert.ok((await w.stores.events.read(id)).some((ev) => ev.kind === 'session_discarded' && ev.data?.session_name === 'fake-1'), '丢弃时记事件')
  w.runner.reply('好', { afterMs: 0 })
  await w.drive(id, 6)
  assert.equal(w.startCalls, 2, '重试新起会话'); assert.equal(w.sendCalls, 0)
}))

test('非 active 链接不调度', async () => withWorld(async (w) => {
  const { id } = await w.addLink({ status: 'revoked' })
  await say(w, id, '你好')
  assert.equal(w.startCalls, 0)
}))

// ───── 旧回复不当新回复（dwc 恢复会话失败，result 仍报 done、round 照涨、ended_at 与 result 是旧值）─────
function dwcStub(w: World, kind: 'stale' | 'fresh' | 'nodate') {
  const st = { kind, round: 1, staleEndedAt: Math.floor(w.clock.now().getTime() / 1000) - 3600, reply: '旧回复' }
  const dwc = createDwcRunner({ command: ['dwc'], quota_command: [], seats: [] }, async () => {
    const o: Record<string, unknown> = { ok: true, status: 'done', round: st.round, result: st.reply, turns: 1 }
    if (st.kind === 'stale') o.ended_at = st.staleEndedAt
    if (st.kind === 'fresh') o.ended_at = Math.floor(w.clock.now().getTime() / 1000)
    return { stdout: JSON.stringify(o), stderr: '', exitCode: 0 }
  })
  const send = w.runner.send.bind(w.runner)
  w.runner.send = async (r, t) => { st.round++; await send(r, t) }
  w.runner.poll = (r) => dwc.poll(r)
  return st
}
const T12b = '稍等，我这边处理一下'

test('dwc 恢复会话失败：round 加一但 ended_at 早于发话，不交付旧回复，走运行器失败路径，消息留在队列，恢复后重新送给代理', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一轮真回复')
  await say(w, id, '你好'); await w.drive(id, 2)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['第一轮真回复'])
  const st = dwcStub(w, 'stale')
  for (const s of ['甲', '乙', '丙']) await say(w, id, s)
  await w.drive(id, 1)
  assert.equal((await w.stores.turn.get(id)).phase, 'idle')
  assert.equal((await w.link(id)).agent.start_failures, 1, '按运行器失败计数')
  assert.deepEqual((await w.stores.queue.read(id)).slice(1).map((q) => q.status), ['pending', 'pending', 'pending'])
  await w.drive(id, 200)
  const link = await w.link(id)
  assert.equal(link.agent.runner_failed, true)
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'runner_failed'), '告警管理员')
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['第一轮真回复', T12b], '对方只看到现有失败文案，没有旧回复')
  assert.equal((await w.stores.messages.readAll(id)).some((m) => m.role === 'agent' && m.text === '旧回复'), false)
  assert.deepEqual((await w.stores.queue.read(id)).slice(1).map((q) => q.status), ['pending', 'pending', 'pending'], '消息仍待发')
  // 登录恢复：运行器给出真实新回合，管理员重试后同一批消息被送给代理并交付新回复
  st.kind = 'fresh'; st.reply = '这次是真回复'
  await retryRunner({ stores: w.stores, engine: w.engine }, id)
  await w.drive(id, 3)
  assert.equal((await visibleAgent(w, id)).at(-1)!.text, '这次是真回复')
  assert.deepEqual((await w.stores.queue.read(id)).map((q) => q.status), ['done', 'done', 'done', 'done'])
}))

test('dwc 返回 ended_at 不早于发话：照常交付', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一轮'); await say(w, id, '你好'); await w.drive(id, 2)
  const st = dwcStub(w, 'fresh'); st.reply = '新回复'
  await say(w, id, '再问'); await w.drive(id, 2)
  assert.equal((await visibleAgent(w, id)).at(-1)!.text, '新回复')
  assert.equal((await w.link(id)).agent.start_failures, 0)
}))

test('dwc 的 result 不带 ended_at（旧版）：维持原行为，照常交付', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一轮'); await say(w, id, '你好'); await w.drive(id, 2)
  const st = dwcStub(w, 'nodate'); st.reply = '兼容回复'
  await say(w, id, '再问'); await w.drive(id, 2)
  assert.equal((await visibleAgent(w, id)).at(-1)!.text, '兼容回复')
}))

test('ended_at 比发话早几秒（时钟误差、回合极快）：仍算本回合完成', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一轮'); await say(w, id, '你好'); await w.drive(id, 2)
  const st = dwcStub(w, 'stale'); st.reply = '快回复'
  st.staleEndedAt = Math.floor(w.clock.now().getTime() / 1000) - 3
  await say(w, id, '再问')
  await w.drive(id, 2)
  assert.equal((await visibleAgent(w, id)).at(-1)!.text, '快回复')
}))

test('旧结果在 sending 阶段就被识别：发话当次 tick 即退回 pending，不进入 running', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('第一轮'); await say(w, id, '你好'); await w.drive(id, 2)
  dwcStub(w, 'stale')
  await say(w, id, '再问')
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'idle'); assert.equal(t.blocked, undefined)
  assert.equal((await w.stores.queue.read(id))[1].status, 'pending')
  assert.equal((await visibleAgent(w, id)).length, 1)
}))

// 运行器的回合号按会话各自从 1 数起；已交付进度与存档 turn 只在同一会话内比较（2026-12-09 lk_2ea8cd2e）。
test('换会话：旧会话已交付到第 11 回合，门户外清掉会话名后新起的会话从第 1 回合起照常交付；回合完成后排队条目接着发出（lk_2ea8cd2e）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await w.stores.turn.save(id, { ...(await w.stores.turn.get(id)), delivered_round: 11, delivered_session: 'dwc-sub-old' })
  w.runner.reply('新会话的第一条回复', { afterMs: 3000 })
  await say(w, id, '重新搞，按我的原型来')
  await w.clock.advance(1000)
  await w.enqueue(id, 'UI 风格遵循规范') // 回合在跑时到达，只入队
  await w.clock.advance(2000); await w.engine.whenIdle() // 只靠回合自己的轮询定时器，不额外 tick
  // 排队条目在回合完成后由同一次调度发出（假运行器默认立即回 '(fake) ok'）
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['新会话的第一条回复', '(fake) ok'])
  assert.equal(w.sendCalls, 1)
  assert.ok((await w.stores.queue.read(id)).every((q) => q.status === 'done'))
  const t = await w.stores.turn.get(id)
  assert.equal(t.delivered_session, 'fake-1'); assert.equal(t.delivered_round, 2)
  assert.equal((await w.link(id)).agent.turns, 2)
  const archived = (await visibleAgent(w, id))[0]
  assert.equal(archived.turn, 1); assert.equal(archived.session, 'fake-1')
}))

test('换会话：存档里旧会话（没记会话名）的同号回复不挡新会话的回复', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await w.stores.messages.append(id, { role: 'agent', kind: 'chat', text: '旧会话第 1 回合', file_ids: [], client_visible: true, takeover: false, turn: 1 })
  w.runner.reply('新会话的第一条回复', { afterMs: 3000 })
  await say(w, id, '你好'); await w.drive(id, 5)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['旧会话第 1 回合', '新会话的第一条回复'])
}))

test('换会话：存档里别的会话记过会话名的同号回复也不挡', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await w.stores.messages.append(id, { role: 'agent', kind: 'chat', text: '旧会话第 1 回合', file_ids: [], client_visible: true, takeover: false, turn: 1, session: 'dwc-sub-old' })
  await w.stores.turn.save(id, { ...(await w.stores.turn.get(id)), delivered_round: 1, delivered_session: 'dwc-sub-old' })
  w.runner.reply('新会话的第一条回复')
  await say(w, id, '你好'); await w.drive(id, 2)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['旧会话第 1 回合', '新会话的第一条回复'])
}))

/** 在当前会话上跑完 n 个回合（每回合一问一答）。 */
async function runRounds(w: World, id: string, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) { w.runner.reply('回复' + i); await say(w, id, '问' + i); await w.drive(id, 1) }
}

test('升级前的旧 turn.json（没有 delivered_session）：已交付号来自旧会话、当前会话跑到第 10 回合，第 11 回合的回复照常交付（lk_2ea8cd2e 线上现场）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await runRounds(w, id, 10)
  const link = await w.link(id)
  // 现场：新会话的第 1～10 回合都被当成已交付吞掉，最近一次完成回合停在旧会话里（早于新会话起会话）；turn.json 只有 delivered_round=11
  await w.stores.links.update(id, (l) => { l.agent.last_turn_at = new Date(Date.parse(link.agent.started_at!) - 60_000).toISOString() })
  await w.stores.turn.save(id, { phase: 'idle', item_ids: [], deliver_reply: false, round_before: 0, resend_done: false, delivered_round: 11 })
  await w.stores.messages.append(id, { role: 'agent', kind: 'chat', text: '旧会话第 11 回合', file_ids: [], client_visible: true, takeover: false, turn: 11, ts: new Date(Date.parse(link.agent.started_at!) - 120_000).toISOString() })
  w.runner.reply('新会话第 11 回合的回复')
  await say(w, id, '第 11 问'); await w.drive(id, 2)
  const texts = (await visibleAgent(w, id)).map((m) => m.text)
  assert.equal(texts.filter((x) => x === '新会话第 11 回合的回复').length, 1)
  const t = await w.stores.turn.get(id)
  assert.equal(t.delivered_round, 11); assert.equal(t.delivered_session, 'fake-1')
}))

test('升级前的旧 turn.json（没有 delivered_session）且回合正在跑：完成时按同样规则判断，不吞新会话的回复', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await runRounds(w, id, 10)
  const link = await w.link(id)
  await w.stores.links.update(id, (l) => { l.agent.last_turn_at = new Date(Date.parse(link.agent.started_at!) - 60_000).toISOString() })
  w.runner.reply('第 11 回合回复', { afterMs: 5000 })
  await say(w, id, '第 11 问')
  const running = await w.stores.turn.get(id)
  assert.equal(running.phase, 'running')
  // 线上现场：升级前发出的回合，turn.json 只有 delivered_round=11、起算号 10
  const { delivered_session: _drop, ...legacy } = running
  await w.stores.turn.save(id, { ...legacy, delivered_round: 11, round_before: 10 })
  const queued = await w.enqueue(id, '回合在跑时追加的一句') // 只入队，不额外 tick
  await w.clock.advance(6000); await w.engine.whenIdle()
  assert.equal((await visibleAgent(w, id)).filter((m) => m.text === '第 11 回合回复').length, 1)
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === queued.id)!.status, 'done', '回合完成后排队条目接着发出')
  assert.ok((await w.stores.events.read(id)).some((e) => e.kind === 'delivered_round_reset'))
}))

test('升级前的旧 turn.json（没有 delivered_session）且已交付号属于当前会话：照旧去重，下一回合照常交付并补记会话名', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await runRounds(w, id, 2)
  const { delivered_session: _drop, ...legacy } = await w.stores.turn.get(id)
  await w.stores.turn.save(id, legacy)
  w.runner.reply('回复3', { afterMs: 3000 })
  await say(w, id, '问3')
  assert.equal((await w.stores.turn.get(id)).round_before, 2)
  assert.equal((await w.stores.turn.get(id)).delivered_session, 'fake-1')
  await w.drive(id, 4)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['回复1', '回复2', '回复3'])
}))

test('首个回合前会话失败被丢弃、重新起会话：已交付进度不带到新会话（seat-repick 丢弃路径）', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await runRounds(w, id, 1)
  // 门户外清掉会话名，下一条消息起新会话；新会话首个回合前就失败并被丢弃（turns 置 0 模拟升级前从未完成回合的链接）
  await w.stores.links.update(id, (l) => { delete l.agent.session_name; l.agent.turns = 0 })
  w.runner.failSessions(1, '额度用尽')
  await say(w, id, '再来'); await w.drive(id, 3)
  assert.ok((await w.stores.events.read(id)).some((e) => e.kind === 'session_discarded'))
  w.runner.reply('第三个会话的回复')
  await w.drive(id, 10)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['回复1', '第三个会话的回复'])
}))

test('管理台读得到的运行期信息：重试等待中给出下次重试时间与共几次；失败转入重试、进入起会话、发出与开始干活都推送链接有变化', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.failStart(1)
  w.runner.reply('好的', { afterMs: 3000 })
  const updates = (): number => w.events.filter((e) => e.type === 'link_updated' && e.link_id === id).length
  const t0 = w.clock.now().getTime()
  await say(w, id, '你好')
  assert.deepEqual(w.engine.agentLive(id), { starting: false, queued: false, retry_at: t0 + 5000 })
  assert.equal(w.engine.retryLimit, 3)
  assert.equal(updates(), 2, '进入起会话一次、失败转入重试一次')
  await w.drive(id, 5)
  assert.equal((await w.stores.turn.get(id)).phase, 'running')
  assert.equal(w.engine.agentLive(id).retry_at, undefined, '起会话成功后不再有下次重试时间')
  assert.equal(updates(), 5, '再次进入起会话、发出、开始干活各一次')
}))

test('回合完成写空闲之前已清零重试次数：写空闲的推送里，有待发消息的链接不会被看成重试中', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.failStart(1)
  w.runner.reply('好的', { afterMs: 3000 })
  const atIdle: number[] = []
  const save = w.stores.turn.save.bind(w.stores.turn)
  w.stores.turn.save = async (lid, t) => { if (lid === id && t.phase === 'idle') atIdle.push((await w.link(id)).agent.start_failures); return save(lid, t) }
  await say(w, id, '你好')
  await w.drive(id, 5)
  assert.equal((await w.stores.turn.get(id)).phase, 'running')
  assert.equal((await w.link(id)).agent.start_failures, 1, '起会话成功不清零')
  await w.enqueue(id, '再问一句')
  await w.drive(id, 3)
  assert.ok(atIdle.length > 0 && atIdle.every((n) => n === 0), '写空闲时的重试次数：' + atIdle.join(','))
}))

/** 包住链接写入：每次写入落盘后、回到调度之前调用 check(前, 后)，用来断言写入顺序。 */
function watchLinkWrites(w: World, id: string, check: (before: LinkRecord, after: LinkRecord) => Promise<void>): void {
  const update = w.stores.links.update.bind(w.stores.links)
  w.stores.links.update = async (lid, fn) => {
    const before = lid === id ? structuredClone(await w.link(id)) : undefined
    const after = await update(lid, fn)
    if (before) await check(before, after)
    return after
  }
}

test('写入顺序：加重试次数时下次时间与重试记录已在；用尽时告警已在、次数与没起来同一次写入', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.failStart(4)
  const seen: string[] = []
  watchLinkWrites(w, id, async (b, a) => {
    if (a.agent.start_failures <= b.agent.start_failures) return
    const ev = await w.stores.events.read(id)
    const n = a.agent.start_failures
    if (n <= w.engine.retryLimit) {
      assert.ok(w.engine.agentLive(id).retry_at !== undefined, '第 ' + n + ' 次：下次时间已记')
      assert.equal(ev.filter((e) => e.kind === 'runner_retry' && e.text.startsWith('第 ')).length, n, '第 ' + n + ' 次：重试记录已写')
      seen.push('retry' + n)
    } else {
      assert.equal(a.agent.runner_failed, true, '用尽：次数与没起来同一次写入')
      assert.ok(ev.some((e) => e.kind === 'alert:runner_failed'), '用尽：告警已写')
      seen.push('failed')
    }
  })
  await say(w, id, '你好')
  await w.drive(id, 200)
  assert.deepEqual(seen, ['retry1', 'retry2', 'retry3', 'failed'])
}))

test('写入顺序：发出后两次核验都看不到代理在跑，置没起来时 send_unverified 告警已在', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  await say(w, id, '先起会话'); await w.drive(id, 1)
  let checked = 0
  watchLinkWrites(w, id, async (b, a) => {
    if (b.agent.runner_failed || !a.agent.runner_failed) return
    assert.ok((await w.stores.events.read(id)).some((e) => e.kind === 'alert:send_unverified'), '置没起来时告警已写')
    checked++
  })
  w.runner.dropNextSend()
  await say(w, id, '会丢两次')
  w.runner.dropNextSend()
  await w.drive(id, 42)
  assert.equal((await w.link(id)).agent.runner_failed, true)
  assert.equal(checked, 1)
}))

test('并发不限时也记下「正在起会话」：起会话命令执行期间 agentLive.starting 为真，结束后复位', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  const seen: boolean[] = []
  const orig = w.runner.start.bind(w.runner)
  w.runner.start = async (spec) => { seen.push(w.engine.agentLive(id).starting); return orig(spec) }
  w.runner.reply('好的', { afterMs: 3000 })
  await say(w, id, '你好')
  assert.deepEqual(seen, [true])
  assert.equal(w.engine.agentLive(id).starting, false)
}))

test('升级前在途的回合（同一会话、起算号 0）：会话报告的是已交付的那一回合、结束于发话前 3 秒，不当成本批回复、不置 done，退回核验', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('', { afterMs: 2000 }); await say(w, id, '问1'); await w.drive(id, 3) // 第 1 回合已交付（空回复，存档里没有）
  await w.clock.advance(30_000)
  const item = await w.enqueue(id, '问2')
  await w.stores.queue.update(id, item.id, (q) => { q.status = 'sent'; q.batch_id = 'b_y' })
  // 升级前写下的在途回合：没有会话名，发话时取结果出错所以起算号为 0
  await w.stores.turn.save(id, { phase: 'running', batch_id: 'b_y', item_ids: [item.id], deliver_reply: true, round_before: 0, sent_at: w.clock.now().toISOString(), resend_done: false, delivered_round: 1 })
  const ended = Math.floor((w.clock.now().getTime() - 3000) / 1000)
  const poll = w.runner.poll.bind(w.runner)
  w.runner.poll = async (r) => { const s = await poll(r); return s.state === 'idle' && s.round === 1 ? { ...s, ended_at: ended, reply: '上一回合的旧回复' } : s }
  await w.engine.tick(id)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), [], '不把上一回合当本批回复交付')
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'sent')
  assert.equal((await w.stores.turn.get(id)).phase, 'sending')
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'round_already_delivered'))
}))

test('升级窗口：旧代码已写入回复（没有会话名）、没来得及记已交付号就升级，重进不重复交付', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('回复1'); await say(w, id, '问1'); await w.drive(id, 1)
  w.runner.reply('回复2', { afterMs: 5000 })
  await w.clock.advance(1000)
  await say(w, id, '问2')
  const { delivered_session: _d, ...legacy } = await w.stores.turn.get(id)
  await w.stores.turn.save(id, legacy)
  await w.stores.messages.append(id, { role: 'agent', kind: 'chat', text: '回复2', file_ids: [], client_visible: true, takeover: false, turn: 2 })
  await w.drive(id, 6)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['回复1', '回复2'])
}))

test('已交付回合的结果：回合号小于本会话已交付号（已交付号记错了会话）且结束时间缺省，按本批回复交付', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('本批的回复', { afterMs: 5000 })
  await say(w, id, '你好')
  const running = await w.stores.turn.get(id)
  await w.stores.turn.save(id, { ...running, round_before: 0, delivered_round: 3, delivered_session: 'fake-1' })
  await w.drive(id, 6)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['本批的回复'])
  assert.ok(w.events.some((e) => e.type === 'alert' && e.code === 'round_already_delivered'))
}))

test('已交付回合的结果：回合号小于已交付号但结束于本次发话前 3 秒，不判为本批，退回核验', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('', { afterMs: 2000 }); await say(w, id, '问1'); await w.drive(id, 3)
  await w.clock.advance(30_000)
  const item = await w.enqueue(id, '问2')
  await w.stores.queue.update(id, item.id, (q) => { q.status = 'sent'; q.batch_id = 'b_z' })
  await w.stores.turn.save(id, { phase: 'running', batch_id: 'b_z', item_ids: [item.id], deliver_reply: true, round_before: 0, sent_at: w.clock.now().toISOString(), resend_done: false, delivered_round: 3, delivered_session: 'fake-1' })
  const ended = Math.floor((w.clock.now().getTime() - 3000) / 1000)
  const poll = w.runner.poll.bind(w.runner)
  w.runner.poll = async (r) => { const s = await poll(r); return s.state === 'idle' && s.round === 1 ? { ...s, ended_at: ended, reply: '更早一回合的旧回复' } : s }
  await w.engine.tick(id)
  assert.equal((await visibleAgent(w, id)).length, 0)
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'sent')
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'sending'); assert.equal(t.round_before, 1)
}))

test('已交付回合的结果：回合号小于已交付号、结束时间缺省，但存档里已有当前会话这一回合的回复，不重复交付，退回核验', async () => withWorld(async (w) => {
  const { id } = await w.addLink()
  w.runner.reply('回复1'); await say(w, id, '问1'); await w.drive(id, 1)
  const item = await w.enqueue(id, '问2')
  await w.stores.queue.update(id, item.id, (q) => { q.status = 'sent'; q.batch_id = 'b_w' })
  await w.stores.turn.save(id, { phase: 'running', batch_id: 'b_w', item_ids: [item.id], deliver_reply: true, round_before: 0, sent_at: w.clock.now().toISOString(), resend_done: false, delivered_round: 3, delivered_session: 'fake-1' })
  await w.engine.tick(id)
  assert.deepEqual((await visibleAgent(w, id)).map((m) => m.text), ['回复1'])
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'sent')
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'sending'); assert.equal(t.round_before, 1, '起算号取会话报告的回合号')
}))

/** 第 1 回合空回复（存档里没有）已交付；本批条目在途、起算号 0（升级前发话时取结果出错）。 */
async function deliveredEmptyRoundThenSent(w: World, batch: string): Promise<{ id: string; item: QueueItem }> {
  const { id } = await w.addLink()
  w.runner.reply('', { afterMs: 2000 }); await say(w, id, '问1'); await w.drive(id, 3)
  await w.clock.advance(30_000)
  const item = await w.enqueue(id, '问2')
  await w.stores.queue.update(id, item.id, (q) => { q.status = 'sent'; q.batch_id = batch })
  await w.stores.turn.save(id, { phase: 'running', batch_id: batch, item_ids: [item.id], deliver_reply: true, round_before: 0, sent_at: w.clock.now().toISOString(), resend_done: false, delivered_round: 1, delivered_session: 'fake-1' })
  return { id, item }
}

test('已交付回合的结果：回合号等于已交付号、结束时间缺省、存档里没有这一回合，不判为本批，退回核验', async () => withWorld(async (w) => {
  const { id, item } = await deliveredEmptyRoundThenSent(w, 'b_e')
  const poll = w.runner.poll.bind(w.runner)
  w.runner.poll = async (r) => { const s = await poll(r); return s.state === 'idle' && s.round === 1 ? { ...s, reply: '上一回合的旧回复' } : s }
  await w.engine.tick(id)
  assert.equal((await visibleAgent(w, id)).length, 0)
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'sent')
  const t = await w.stores.turn.get(id)
  assert.equal(t.phase, 'sending'); assert.equal(t.round_before, 1)
}))

test('已交付回合的结果：结束时间与发话在同一秒（ended_at 截断到秒），分不出先后，不判为本批', async () => withWorld(async (w) => {
  const { id, item } = await deliveredEmptyRoundThenSent(w, 'b_p')
  const sentMs = Date.parse((await w.stores.turn.get(id)).sent_at!)
  const poll = w.runner.poll.bind(w.runner)
  w.runner.poll = async (r) => { const s = await poll(r); return s.state === 'idle' && s.round === 1 ? { ...s, ended_at: Math.floor(sentMs / 1000) + 1, reply: '上一回合的旧回复' } : s }
  await w.engine.tick(id)
  assert.equal((await visibleAgent(w, id)).length, 0)
  assert.equal((await w.stores.queue.read(id)).find((q) => q.id === item.id)!.status, 'sent')
  assert.equal((await w.stores.turn.get(id)).phase, 'sending')
}))
