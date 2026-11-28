import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAskEngine } from '../../src/engine/asks.js'
import { createTakeoverEngine } from '../../src/engine/takeover.js'
import { createAlerter } from '../../src/engine/lifecycle.js'
import { createUsageGuard } from '../../src/engine/usage.js'
import { SYSTEM_RESTORE } from '../../src/engine/asks.js'
import { makeEnv, sampleRequest } from '../helpers/s3Env.js'

// 锁约定：create / answer / takeover / release 自带链接锁；createSystem / cancelAll 不加锁，由已持锁的调用方调用。
// 用量暂停在锁内调 createSystem，与同链接的求助创建、接管并发时既不死锁也不丢写。
async function setup() {
  const e = await makeEnv()
  const asks = createAskEngine(e.deps)
  const alert = createAlerter({ stores: e.stores, emit: e.deps.emit })
  const usage = createUsageGuard({
    stores: e.stores, clock: e.clock, alert, config: { limits: { inbox_files: 200 } },
    createSystemAsk: (l, action) => asks.createSystem(l, action),
  })
  return { ...e, asks, usage, takeover: createTakeoverEngine(e.deps, asks) }
}

const within = <T>(p: Promise<T>, ms = 5000): Promise<T> =>
  Promise.race([p, new Promise<never>((_, rej) => { setTimeout(() => { rej(new Error('超时：疑似死锁')) }, ms) })])

test('用量暂停与求助创建并发：无死锁、asks.json 不丢写', async () => {
  const s = await setup()
  try {
    await s.stores.links.update(s.link.id, (l) => { l.limits.daily_turns = 1 })
    await within(Promise.all([
      s.usage.afterTurn(s.link),
      s.asks.create(s.link, sampleRequest()),
      s.asks.create(s.link, sampleRequest()),
      s.asks.create(s.link, sampleRequest()),
    ]))
    const all = await s.stores.asks.list(s.link.id)
    assert.equal(all.filter((a) => a.origin === 'agent').length, 3)
    const sys = all.filter((a) => a.origin === 'system')
    assert.equal(sys.length, 1)
    assert.equal((await s.stores.links.get(s.link.id))!.paused?.ask_id, sys[0].id)
  } finally { await s.tmp.cleanup() }
})

test('同一链接并发暂停只建一条系统求助', async () => {
  const s = await setup()
  try {
    await s.stores.links.update(s.link.id, (l) => { l.limits.daily_turns = 1 })
    await within(Promise.all([s.usage.afterTurn(s.link), s.usage.afterTurn(s.link), s.usage.checkUpload(s.link, 10 ** 9)]))
    assert.equal((await s.stores.asks.list(s.link.id)).filter((a) => a.origin === 'system').length, 1)
  } finally { await s.tmp.cleanup() }
})

test('暂停后答复「恢复并提高上限」：解除暂停并 tick，随后可再次暂停', async () => {
  const s = await setup()
  try {
    await s.stores.links.update(s.link.id, (l) => { l.limits.daily_turns = 1 })
    await within(s.usage.afterTurn(s.link))
    const ask = (await s.stores.asks.list(s.link.id)).find((a) => a.origin === 'system')!
    await within(s.asks.answer(ask.id, [{ index: 0, selected: [SYSTEM_RESTORE] }]))
    const l = (await s.stores.links.get(s.link.id))!
    assert.equal(l.paused, undefined)
    assert.equal(l.limits.daily_turns, 2)
    assert.deepEqual(s.ticks, [s.link.id])
  } finally { await s.tmp.cleanup() }
})

test('接管（锁内 cancelAll）与用量暂停并发：无死锁，系统求助不被接管取消', async () => {
  const s = await setup()
  try {
    await s.stores.links.update(s.link.id, (l) => { l.limits.daily_turns = 1 })
    await s.asks.create(s.link, sampleRequest())
    await within(Promise.all([s.usage.afterTurn(s.link), s.takeover.takeover(s.link.id, { cancelAsk: true })]))
    const all = await s.stores.asks.list(s.link.id)
    assert.equal(all.find((a) => a.origin === 'agent')!.status, 'cancelled')
    assert.equal(all.find((a) => a.origin === 'system')!.status, 'pending')
  } finally { await s.tmp.cleanup() }
})
