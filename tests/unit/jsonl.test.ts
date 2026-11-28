import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { JsonlFile } from '../../src/util/jsonl.js'
import { makeTmp } from '../helpers/tmpData.js'

test('追加与读回保持顺序；文件不存在读到空数组', async () => {
  const tmp = await makeTmp('jsonl')
  try {
    const f = new JsonlFile<{ n: number }>(join(tmp.dir, 'sub', 'm.jsonl'))
    assert.deepEqual(await f.readAll(), [])
    await f.append({ n: 1 }); await f.append({ n: 2 })
    assert.deepEqual(await f.readAll(), [{ n: 1 }, { n: 2 }])
  } finally { await tmp.cleanup() }
})

test('最后一行不完整时丢弃它，前面各行照读', async () => {
  const tmp = await makeTmp('jsonl')
  try {
    const p = join(tmp.dir, 'm.jsonl')
    const f = new JsonlFile<{ n: number }>(p)
    await f.append({ n: 1 })
    await appendFile(p, '{"n":2')
    assert.deepEqual(await f.readAll(), [{ n: 1 }])
  } finally { await tmp.cleanup() }
})

test('不完整尾行之后再追加：新记录不被拼进坏行', async () => {
  const tmp = await makeTmp('jsonl')
  try {
    const p = join(tmp.dir, 'm.jsonl')
    const f = new JsonlFile<{ n: number }>(p)
    await f.append({ n: 1 })
    await appendFile(p, '{"n":2')
    await f.append({ n: 3 })
    assert.deepEqual(await f.readAll(), [{ n: 1 }, { n: 3 }])
  } finally { await tmp.cleanup() }
})

test('中间行损坏抛错（只容忍尾行）', async () => {
  const tmp = await makeTmp('jsonl')
  try {
    const p = join(tmp.dir, 'm.jsonl')
    await appendFile(p, '{"n":1}\nnot json\n{"n":3}\n')
    await assert.rejects(new JsonlFile(p).readAll())
  } finally { await tmp.cleanup() }
})

test('并发追加不丢不串', async () => {
  const tmp = await makeTmp('jsonl')
  try {
    const f = new JsonlFile<{ n: number }>(join(tmp.dir, 'm.jsonl'))
    await Promise.all(Array.from({ length: 50 }, (_, n) => f.append({ n })))
    const all = await f.readAll()
    assert.deepEqual(all.map((x) => x.n).sort((a, b) => a - b), Array.from({ length: 50 }, (_, i) => i))
  } finally { await tmp.cleanup() }
})

test('rewrite 整体替换内容', async () => {
  const tmp = await makeTmp('jsonl')
  try {
    const p = join(tmp.dir, 'm.jsonl')
    const f = new JsonlFile<{ n: number }>(p)
    await f.append({ n: 1 })
    await f.rewrite([{ n: 9 }])
    assert.deepEqual(await f.readAll(), [{ n: 9 }])
    assert.equal(await readFile(p, 'utf8'), '{"n":9}\n')
  } finally { await tmp.cleanup() }
})
