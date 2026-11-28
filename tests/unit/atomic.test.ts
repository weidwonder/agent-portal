import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { atomicWriteJson, readJsonOr } from '../../src/util/atomic.js'
import { makeTmp } from '../helpers/tmpData.js'

test('写入后可读回，且同目录不留临时文件', async () => {
  const tmp = await makeTmp('atomic')
  try {
    const p = join(tmp.dir, 'a.json')
    await atomicWriteJson(p, { x: 1 })
    assert.deepEqual(JSON.parse(await readFile(p, 'utf8')), { x: 1 })
    assert.deepEqual(await readdir(tmp.dir), ['a.json'])
  } finally { await tmp.cleanup() }
})

test('覆盖写保持原子：并发写只会得到某一份完整内容', async () => {
  const tmp = await makeTmp('atomic')
  try {
    const p = join(tmp.dir, 'a.json')
    await Promise.all(Array.from({ length: 20 }, (_, i) => atomicWriteJson(p, { i, pad: 'x'.repeat(10000) })))
    const v = JSON.parse(await readFile(p, 'utf8'))
    assert.equal(typeof v.i, 'number')
    assert.deepEqual(await readdir(tmp.dir), ['a.json'])
  } finally { await tmp.cleanup() }
})

test('序列化失败（循环引用）时不动旧文件、不留半文件', async () => {
  const tmp = await makeTmp('atomic')
  try {
    const p = join(tmp.dir, 'a.json')
    await atomicWriteJson(p, { ok: true })
    const cyc: Record<string, unknown> = {}; cyc.self = cyc
    await assert.rejects(atomicWriteJson(p, cyc))
    assert.deepEqual(JSON.parse(await readFile(p, 'utf8')), { ok: true })
    assert.deepEqual(await readdir(tmp.dir), ['a.json'])
  } finally { await tmp.cleanup() }
})

test('rename 失败（目标是目录）时清掉临时文件，旧状态不变', async () => {
  const tmp = await makeTmp('atomic')
  try {
    const p = join(tmp.dir, 'target')
    await atomicWriteJson(join(tmp.dir, 'other.json'), 1)
    await import('node:fs/promises').then((fs) => fs.mkdir(p))
    await assert.rejects(atomicWriteJson(p, { a: 1 }))
    assert.deepEqual((await readdir(tmp.dir)).sort(), ['other.json', 'target'])
  } finally { await tmp.cleanup() }
})

test('mode 参数生效', async () => {
  const tmp = await makeTmp('atomic')
  try {
    const p = join(tmp.dir, 'k.json')
    await atomicWriteJson(p, {}, 0o600)
    assert.equal((await stat(p)).mode & 0o777, 0o600)
  } finally { await tmp.cleanup() }
})

test('readJsonOr：不存在返回默认值，损坏抛错', async () => {
  const tmp = await makeTmp('atomic')
  try {
    const p = join(tmp.dir, 'n.json')
    assert.deepEqual(await readJsonOr(p, { d: 1 }), { d: 1 })
    await writeFile(p, '{bad')
    await assert.rejects(readJsonOr(p, {}))
  } finally { await tmp.cleanup() }
})
