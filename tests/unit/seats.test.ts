import { test } from 'node:test'
import assert from 'node:assert/strict'
import { selectSeat } from '../../src/runner/seats.js'
import { parseQuota } from '../../src/runner/dwc-parse.js'
import { fixture } from '../helpers/dwcStub.js'

const edge = () => parseQuota(fixture('quota-edge.json'))
const names = (...n: string[]) => n

test('场景固定席位：跳过选座，不看额度与席位列表', () => {
  const r = selectSeat('pinned', names('a1'), edge())
  assert.equal(r?.seat, 'pinned'); assert.match(r!.reason, /固定/)
})

test('优先池：5 小时 >80% 且周 >8%，周重置早者优先；未知或无效重置排后；平局字典序', () => {
  // a1(90/50, 12-02) a2(95/40, 11-30) a3(99/20, 重置 null) a4(80 不严格大于 80) a5(周 8 不严格大于 8)
  // a6(周未知) a7(建议切换，排除) a8(99/60, 重置无效)
  assert.equal(selectSeat(undefined, names('a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'), edge())?.seat, 'a2')
  assert.equal(selectSeat(undefined, names('a1', 'a3', 'a8'), edge())?.seat, 'a1')
  assert.equal(selectSeat(undefined, names('a3', 'a8'), edge())?.seat, 'a3') // 都排后，字典序
})

test('优先池非空时池外席位不抢先，即使池外 5 小时剩余更多', () => {
  assert.equal(selectSeat(undefined, names('a7', 'a4', 'a1'), edge())?.seat, 'a1')
})

test('优先池为空：按 5 小时剩余从多到少，平局字典序；周读数未知的席位仍参与', () => {
  // a4(80) a5(99, 周 8) a6(99, 周未知)：不在优先池 → 99 平局取字典序 a5
  assert.equal(selectSeat(undefined, names('a4', 'a5', 'a6'), edge())?.seat, 'a5')
  assert.equal(selectSeat(undefined, names('a4', 'a6'), edge())?.seat, 'a6')
})

test('排除建议切换与不可用；全部被排除则选不出', () => {
  assert.equal(selectSeat(undefined, names('a7'), edge()), null)
  const q = edge().map((x) => x.seat === 'a4' ? { ...x, status: 'unavailable' } : x)
  assert.equal(selectSeat(undefined, names('a4'), q), null)
})

test('配置里有、额度输出里没有的席位不参与（读不到就不能证明可用）', () => {
  assert.equal(selectSeat(undefined, names('ghost', 'a4'), edge())?.seat, 'a4')
})

test('额度读不到（null 或空）：按列表顺序取第一个，reason 说明', () => {
  for (const q of [null, []]) {
    const r = selectSeat(undefined, names('z', 'a'), q)
    assert.equal(r?.seat, 'z'); assert.match(r!.reason, /额度读不到/)
  }
})

test('席位列表为空且无固定席位：选不出', () => {
  assert.equal(selectSeat(undefined, [], edge()), null)
  assert.equal(selectSeat(undefined, [], null), null)
})

test('真实额度输出（夹具）能选出席位', () => {
  const r = selectSeat(undefined, names('2nd', 'seatA', 'seatB', 'seatC', 'seatD', 'seatF', 'seatG'), parseQuota(fixture('quota.json')))
  // 5 小时 >80% 且周 >8%：seatA(99/51) seatB(100/99) seatC(100/57) seatF(100/76)；周重置最早的是 seatA
  assert.equal(r?.seat, 'seatA')
})
