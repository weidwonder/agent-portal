import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWindowLimiter } from '../../src/util/ratelimit.js'

test('窗口内最多 limit 次，窗口滑过后恢复；不同键互不影响；forget 清键', () => {
  const l = createWindowLimiter(2, 1000)
  assert.equal(l.hit('a', 0), true); assert.equal(l.hit('a', 100), true)
  assert.equal(l.hit('a', 200), false)
  assert.equal(l.hit('b', 200), true)
  assert.equal(l.hit('a', 1001), true, '第一次已滑出窗口')
  l.forget('a')
  assert.equal(l.hit('a', 1002), true); assert.equal(l.hit('a', 1003), true); assert.equal(l.hit('a', 1004), false)
})
