import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createIds, normalizeIp } from '../../src/util/ids.js'

test('各类标识的形态', () => {
  const ids = createIds()
  assert.match(ids.linkId(), /^lk_[0-9a-f]{8}$/)
  assert.match(ids.token(), /^[A-Za-z0-9]{16}$/)
  assert.match(ids.agentKey(), /^[0-9a-f]{64}$/)
  assert.match(ids.fileId(), /^f_[0-9a-f]{8}$/)
  assert.match(ids.envelopeTag(), /^[0-9a-f]{6}$/)
  assert.match(ids.generic('q'), /^q_[0-9a-f]{8}$/)
})
test('令牌不重复（抽样）', () => {
  const ids = createIds(); const s = new Set(Array.from({ length: 500 }, () => ids.token()))
  assert.equal(s.size, 500)
})
test('可注入随机源，结果可复现', () => {
  const mk = () => { let n = 0; return (len: number) => Buffer.alloc(len, ++n) }
  assert.equal(createIds(mk()).linkId(), createIds(mk()).linkId())
  assert.equal(createIds(mk()).linkId(), 'lk_01010101')
})
test('令牌取值拒绝会造成取模偏差的字节（≥248 重抽）', () => {
  let calls = 0
  const ids = createIds((len: number) => Buffer.alloc(len, calls++ === 0 ? 255 : 1))
  assert.equal(ids.token(), 'B'.repeat(16))
})
test('normalizeIp：IPv4-mapped IPv6 归一为 IPv4', () => {
  assert.equal(normalizeIp('::ffff:192.168.50.5'), '192.168.50.5')
  assert.equal(normalizeIp('192.168.50.5'), '192.168.50.5')
  assert.equal(normalizeIp('::1'), '::1')
})
