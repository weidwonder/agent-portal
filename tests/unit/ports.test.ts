import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPortAllocator } from '../../src/workspace/ports.js'
import { makeTmp } from '../helpers/tmpData.js'

test('端口：取池内最小空闲，同一链接重复申请得到同一个', async () => {
  const tmp = await makeTmp('ports')
  try {
    const p = createPortAllocator(tmp.dir, { from: 7310, to: 7312 })
    assert.equal(p.allocate('lk_1'), 7310)
    assert.equal(p.allocate('lk_2'), 7311)
    assert.equal(p.allocate('lk_1'), 7310)
  } finally { await tmp.cleanup() }
})

test('端口：释放后最小空闲端口被复用，释放未持有的链接无副作用', async () => {
  const tmp = await makeTmp('ports')
  try {
    const p = createPortAllocator(tmp.dir, { from: 7310, to: 7312 })
    p.allocate('lk_1'); p.allocate('lk_2'); p.allocate('lk_3')
    p.release('lk_1')
    p.release('lk_nope')
    assert.equal(p.allocate('lk_4'), 7310)
  } finally { await tmp.cleanup() }
})

test('端口：池满时抛错，已有占用不变', async () => {
  const tmp = await makeTmp('ports')
  try {
    const p = createPortAllocator(tmp.dir, { from: 7310, to: 7311 })
    p.allocate('lk_1'); p.allocate('lk_2')
    assert.throws(() => p.allocate('lk_3'), /port pool exhausted/)
    assert.equal(p.allocate('lk_2'), 7311)
  } finally { await tmp.cleanup() }
})

test('端口：占用表落在 ports.json，新实例读到同样的占用', async () => {
  const tmp = await makeTmp('ports')
  try {
    const a = createPortAllocator(tmp.dir, { from: 7310, to: 7312 })
    a.allocate('lk_1'); a.allocate('lk_2')
    const table = JSON.parse(await readFile(join(tmp.dir, 'ports.json'), 'utf8'))
    assert.deepEqual(table, { '7310': 'lk_1', '7311': 'lk_2' })
    const b = createPortAllocator(tmp.dir, { from: 7310, to: 7312 })
    assert.equal(b.allocate('lk_2'), 7311)
    assert.equal(b.allocate('lk_3'), 7312)
  } finally { await tmp.cleanup() }
})

test('端口：池外的旧占用不影响分配，也不被丢弃', async () => {
  const tmp = await makeTmp('ports')
  try {
    const wide = createPortAllocator(tmp.dir, { from: 7300, to: 7312 })
    assert.equal(wide.allocate('lk_old'), 7300)
    const narrow = createPortAllocator(tmp.dir, { from: 7310, to: 7312 })
    assert.equal(narrow.allocate('lk_new'), 7310)
    narrow.release('lk_old')
    assert.equal(JSON.parse(await readFile(join(tmp.dir, 'ports.json'), 'utf8'))['7300'], undefined)
  } finally { await tmp.cleanup() }
})
