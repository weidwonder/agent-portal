import { test } from 'node:test'
import assert from 'node:assert/strict'
import { withLink } from '../../src/util/mutex.js'

const tick = () => new Promise<void>((r) => setImmediate(r))

test('同一链接的临界区串行，按到达顺序执行', async () => {
  const log: string[] = []
  const run = (name: string) => withLink('lk_00000001', async () => {
    log.push(name + ':in'); await tick(); await tick(); log.push(name + ':out')
  })
  await Promise.all([run('a'), run('b'), run('c')])
  assert.deepEqual(log, ['a:in', 'a:out', 'b:in', 'b:out', 'c:in', 'c:out'])
})

test('不同链接互不阻塞', async () => {
  const log: string[] = []
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const a = withLink('lk_0000000a', async () => { log.push('a:in'); await gate; log.push('a:out') })
  await tick()
  await withLink('lk_0000000b', async () => { log.push('b') })
  assert.deepEqual(log, ['a:in', 'b'])
  release(); await a
  assert.deepEqual(log, ['a:in', 'b', 'a:out'])
})

test('临界区抛错后锁释放，错误原样传出', async () => {
  await assert.rejects(withLink('lk_0000000c', async () => { throw new Error('boom') }), /boom/)
  assert.equal(await withLink('lk_0000000c', async () => 7), 7)
})
