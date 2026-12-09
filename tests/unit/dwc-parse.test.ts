import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseAck, parseQuota, parseResult, parseRunOutput } from '../../src/runner/dwc-parse.js'
import { fixture } from '../helpers/dwcStub.js'

test('parseResult：在跑只有 status/name/detail，映射为 running 且无回复', () => {
  const s = parseResult(fixture('result-running.json'))
  assert.deepEqual(s, { state: 'running', round: 0, reply: null, detail: '还在跑，结束后再取（wait 可阻塞等完）' })
})

test('parseResult：done 映射为 idle，round 与最后一轮全文原样带出，log 取日志路径', () => {
  const s = parseResult(fixture('result-done.json'))
  assert.equal(s.state, 'idle'); assert.equal(s.round, 1)
  assert.match(s.reply ?? '', /^报告已写好。\n/)
  assert.equal(s.log_path, '/logs/dwc-sub-fx-1/stream.jsonl')
  assert.equal(parseResult(fixture('result-done-round2.json')).round, 2)
})

test('parseResult：failed / failed_to_start 映射为 failed，detail 取 error_summary（空则回落 status）', () => {
  const f = parseResult(fixture('result-failed.json'))
  assert.equal(f.state, 'failed'); assert.match(f.detail ?? '', /Claude Code can't use/)
  const g = parseResult(fixture('result-failed-to-start.json'))
  assert.equal(g.state, 'failed'); assert.equal(g.detail, 'failed_to_start')
})

test('parseResult：续聊没跑起来（dwclaude 04d6ff7 起）报 failed，轮次不增、不带上一轮结果与结束时间', () => {
  const s = parseResult(fixture('result-resume-not-started.json'))
  assert.equal(s.state, 'failed'); assert.equal(s.round, 1); assert.equal(s.reply, null)
  assert.equal(s.detail, '使用位登录已过期'); assert.equal(s.ended_at, undefined)
})

test('parseResult：stopped 与 unknown_name 都是 gone', () => {
  assert.equal(parseResult(fixture('result-stopped.json')).state, 'gone')
  assert.equal(parseResult(fixture('error-unknown-name.json')).state, 'gone')
})

test('parseResult：不是 JSON、或状态词不认识，抛错而不是猜', () => {
  assert.throws(() => parseResult('用法：dwc-sub …'), /result/)
  assert.throws(() => parseResult('{"ok":true,"status":"weird","name":"x"}'), /weird/)
  assert.throws(() => parseResult('{"ok":false,"error":"boom"}'), /boom/)
})

test('parseResult：输出前后带空行或日志行时取 JSON 行', () => {
  const s = parseResult('\nnote: x\n' + fixture('result-done.json') + '\n')
  assert.equal(s.state, 'idle')
})

test('parseQuota：真实输出解出每个席位的双窗读数，null 保持 null', () => {
  const q = parseQuota(fixture('quota.json'))
  assert.deepEqual(q.map((x) => x.seat), ['2nd', 'seatA', 'seatB', 'seatC', 'seatD', 'seatF', 'seatG'])
  const seatA = q.find((x) => x.seat === 'seatA')!
  assert.deepEqual(seatA, { seat: 'seatA', status: 'normal', five_hour_remaining_pct: 99, five_hour_resets_at: '2026-11-28T10:49:59.600391+00:00',
    week_remaining_pct: 51, week_resets_at: '2026-11-28T17:59:59.600406+00:00', note: '' })
  const w3 = q.find((x) => x.seat === 'seatD')!
  assert.equal(w3.five_hour_remaining_pct, null); assert.equal(w3.week_remaining_pct, null); assert.equal(w3.week_resets_at, null)
})

test('parseQuota：ok 为 false 或缺 seats 抛错', () => {
  assert.throws(() => parseQuota('{"ok":false,"error":"x"}'), /quota/)
  assert.throws(() => parseQuota('nope'), /quota/)
  assert.throws(() => parseQuota('{"ok":true}'), /quota/)
})

test('parseRunOutput：取 name、log，confined/guarded 原样（缺则 undefined）', () => {
  const r = parseRunOutput(fixture('run-ok.json'))
  assert.equal(r.name, 'dwc-sub-fx-1'); assert.equal(r.log, '/logs/dwc-sub-fx-1/stream.jsonl')
  assert.equal(r.confined, true); assert.equal(r.guarded, true)
  const legacy = parseRunOutput('{"name":"n","log":"/l"}')
  assert.equal(legacy.confined, undefined); assert.equal(legacy.guarded, undefined)
  assert.throws(() => parseRunOutput('用法：dwc-sub …'), /run/)
  assert.throws(() => parseRunOutput('{"ok":false,"error":"seat_unavailable"}'), /seat_unavailable/)
})

test('parseAck：成功与失败、unknown_name', () => {
  assert.deepEqual(parseAck(fixture('send-ok.json')), { ok: true })
  assert.deepEqual(parseAck(fixture('error-unknown-name.json')), { ok: false, error: 'unknown_name', detail: '登记无此子会话（名字须精确，拒 glob/路径分隔）' })
  assert.deepEqual(parseAck('garbage'), { ok: false, error: 'unparseable', detail: 'garbage' })
})

test('parseResult：done 带出 ended_at（Unix 秒）；缺省或非数字时不带该字段', () => {
  const raw = '{"ok":true,"status":"done","round":8,"ended_at":1796014566,"result":"预览链接","turns":1}'
  assert.deepEqual(parseResult(raw), { state: 'idle', round: 8, reply: '预览链接', ended_at: 1796014566 })
  assert.equal(parseResult(fixture('result-done.json')).ended_at, 1795833473, '真实夹具自带 ended_at')
  assert.equal('ended_at' in parseResult('{"ok":true,"status":"done","round":1,"result":"a"}'), false)
  assert.equal('ended_at' in parseResult('{"ok":true,"status":"done","round":1,"ended_at":"x","result":"a"}'), false)
})
