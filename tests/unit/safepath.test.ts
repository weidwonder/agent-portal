import { test } from 'node:test'
import assert from 'node:assert/strict'
import { safeJoin, sanitizeFileName } from '../../src/util/safepath.js'

test('safeJoin：根内相对路径返回绝对路径', () => {
  assert.equal(safeJoin('/data/ws', 'repo/a.md'), '/data/ws/repo/a.md')
  assert.equal(safeJoin('/data/ws', 'repo/../b'), '/data/ws/b')
})
test('safeJoin：越界、绝对路径、空字节返回 null', () => {
  assert.equal(safeJoin('/data/ws', '../x'), null)
  assert.equal(safeJoin('/data/ws', 'a/../../x'), null)
  assert.equal(safeJoin('/data/ws', '/etc/passwd'), null)
  assert.equal(safeJoin('/data/ws', 'a\0b'), null)
  assert.equal(safeJoin('/data/ws', '../ws-evil/x'), null)
})
test('safeJoin：恰为根本身允许', () => { assert.equal(safeJoin('/data/ws', '.'), '/data/ws') })

test('sanitizeFileName：去路径分隔与控制字符，NFC，≤120，空则 file', () => {
  assert.equal(sanitizeFileName('a/b\\c.txt'), 'abc.txt')
  assert.equal(sanitizeFileName('x\u0000y\u0007.md'), 'xy.md')
  assert.equal(sanitizeFileName('e\u0301.txt'), '\u00e9.txt')
  assert.equal(sanitizeFileName('a'.repeat(300)).length, 120)
  assert.equal(sanitizeFileName(''), 'file')
  assert.equal(sanitizeFileName('///'), 'file')
})
test('sanitizeFileName：保留扩展名地截断', () => {
  const n = sanitizeFileName('a'.repeat(200) + '.pdf')
  assert.equal(n.length, 120); assert.ok(n.endsWith('.pdf'))
})
