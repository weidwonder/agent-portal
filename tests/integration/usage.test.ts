import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createUsageGuard } from '../../src/engine/usage.js'
import { createAlerter } from '../../src/engine/lifecycle.js'
import { createStores } from '../../src/store/index.js'
import type { AskRecord } from '../../src/types/ask.js'
import type { PortalEvent } from '../../src/types/events.js'
import { FakeClock } from '../helpers/fakeClock.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp } from '../helpers/tmpData.js'

const MiB = 1024 * 1024

async function setup(limits: Partial<ReturnType<typeof sampleLink>['limits']> = {}, inboxFiles = 200) {
  const tmp = await makeTmp('usage')
  const clock = new FakeClock()
  const stores = createStores(tmp.dir, clock)
  const events: PortalEvent[] = []
  const alert = createAlerter({ stores, emit: (e) => { events.push(e) } })
  const asks: AskRecord[] = []
  const root = join(tmp.dir, 'workspaces', 'lk_00000001')
  await mkdir(join(root, 'repo'), { recursive: true })
  const link = await stores.links.create(sampleLink({
    limits: { daily_turns: 3, disk_mb: 1, file_mb: 2, exchange_mb: 5, ...limits },
    workspace: { root, inbox: join(root, 'inbox'), preview: join(root, 'preview') },
  }))
  const guard = createUsageGuard({
    stores, clock, alert, config: { limits: { inbox_files: inboxFiles } },
    createSystemAsk: async (l, action) => {
      const rec = { id: 'ask_' + (asks.length + 1), status: 'pending', origin: 'system', system_action: action } as AskRecord
      asks.push(rec); await stores.asks.add(l.id, rec); return rec
    },
  })
  return { tmp, clock, stores, events, asks, link, guard, root }
}

test('每日回合数：第 daily_turns 个回合结束后暂停并创建一条系统求助，不重复暂停', async () => {
  const s = await setup()
  try {
    await s.guard.afterTurn(s.link); await s.guard.afterTurn(s.link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused, undefined)
    await s.guard.afterTurn(s.link)
    const link = (await s.stores.links.get(s.link.id))!
    assert.equal(link.paused?.reason, 'daily_turns')
    assert.equal(link.paused?.ask_id, 'ask_1')
    assert.deepEqual(s.asks[0].system_action, { kind: 'usage_pause', link_id: s.link.id, limit: 'daily_turns' })
    await s.guard.afterTurn(s.link) // 已暂停，不再建求助
    assert.equal(s.asks.length, 1)
    assert.equal(s.events.filter((e) => e.type === 'alert' && e.code === 'usage_paused').length, 1)
    assert.match(await (await import('node:fs/promises')).readFile(s.stores.paths.eventsLog, 'utf8'), /usage_paused/)
    assert.equal((await s.stores.usage.get(s.link.id)).paused_reason, 'daily_turns')
  } finally { await s.tmp.cleanup() }
})

test('每日回合数为 null 或缺省：跑很多回合不暂停、不告警；填数字仍按上限拦', async () => {
  for (const cap of [null, undefined]) {
    const s = await setup({ daily_turns: cap as unknown as null, disk_mb: 99 })
    try {
      if (cap === undefined) await s.stores.links.update(s.link.id, (l) => { delete (l.limits as Partial<typeof l.limits>).daily_turns })
      for (let i = 0; i < 200; i++) await s.guard.afterTurn(s.link)
      assert.equal((await s.stores.links.get(s.link.id))!.paused, undefined)
      assert.equal(s.asks.length, 0); assert.equal(s.events.length, 0)
      assert.equal((await s.stores.usage.get(s.link.id)).turns, 200, '回合数照常计')
    } finally { await s.tmp.cleanup() }
  }
  const s = await setup({ daily_turns: 5, disk_mb: 99 })
  try {
    for (let i = 0; i < 4; i++) await s.guard.afterTurn(s.link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused, undefined)
    await s.guard.afterTurn(s.link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused?.reason, 'daily_turns')
  } finally { await s.tmp.cleanup() }
})

test('跨日：回合计数清零，前一天的回合不计入今天', async () => {
  const s = await setup({ daily_turns: 2 })
  try {
    await s.guard.afterTurn(s.link)
    await s.clock.advance(30 * 3600_000)
    await s.guard.afterTurn(s.link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused, undefined)
    assert.equal((await s.stores.usage.get(s.link.id)).turns, 1)
    await s.guard.afterTurn(s.link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused?.reason, 'daily_turns')
  } finally { await s.tmp.cleanup() }
})

test('磁盘占用：工作区总字节超 disk_mb 暂停；符号链接不跟随', async () => {
  const s = await setup({ daily_turns: 99, disk_mb: 1 })
  try {
    await mkdir(join(s.tmp.dir, 'outside'), { recursive: true })
    await writeFile(join(s.tmp.dir, 'outside', 'big.bin'), Buffer.alloc(3 * MiB))
    await symlink(join(s.tmp.dir, 'outside'), join(s.root, 'repo', 'link'))
    await writeFile(join(s.root, 'repo', 'a.bin'), Buffer.alloc(MiB - 10))
    await s.guard.afterTurn(s.link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused, undefined, '链出工作区的目标不计入占用')
    await writeFile(join(s.root, 'repo', 'b.bin'), Buffer.alloc(20))
    await s.guard.afterTurn(s.link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused?.reason, 'disk')
  } finally { await s.tmp.cleanup() }
})

test('磁盘占用计算失败按未超限处理并记事件，不阻断', async () => {
  const s = await setup({ daily_turns: 99, disk_mb: 1 })
  try {
    const link = await s.stores.links.update(s.link.id, (l) => { l.workspace!.root = join(s.tmp.dir, 'does-not-exist') })
    await s.guard.afterTurn(link)
    assert.equal((await s.stores.links.get(s.link.id))!.paused, undefined)
  } finally { await s.tmp.cleanup() }
})

test('上传：单文件超 file_mb → file_size 并暂停', async () => {
  const s = await setup()
  try {
    assert.equal(await s.guard.checkUpload(s.link, 2 * MiB), 'ok')
    assert.equal(await s.guard.checkUpload(s.link, 2 * MiB + 1), 'file_size')
    const link = (await s.stores.links.get(s.link.id))!
    assert.equal(link.paused?.reason, 'file_size')
    assert.equal(s.asks.length, 1)
  } finally { await s.tmp.cleanup() }
})

test('上传：往来总量（含已有文件，不含已删除）超 exchange_mb → exchange_total 并暂停', async () => {
  const s = await setup({ file_mb: 4, exchange_mb: 5 })
  try {
    const mk = (id: string, bytes: number, extra = {}) => s.stores.files.add(s.link.id, { id, name: id + '.bin', bytes, sha256: id, direction: 'client_to_agent', ...extra })
    await mk('f_1', 2 * MiB); await mk('f_2', 2 * MiB); await mk('f_gone', 3 * MiB, { deleted_at: '2026-01-01T00:00:00.000Z' })
    assert.equal(await s.guard.checkUpload(s.link, MiB), 'ok')
    assert.equal(await s.guard.checkUpload(s.link, MiB + 1), 'exchange_total')
    assert.equal((await s.stores.links.get(s.link.id))!.paused?.reason, 'exchange_total')
  } finally { await s.tmp.cleanup() }
})

test('上传：收件文件数达到 inbox_files → exchange_total；代理发给对方的文件不计入文件数', async () => {
  const s = await setup({}, 2)
  try {
    await s.stores.files.add(s.link.id, { id: 'f_a', name: 'a', bytes: 1, sha256: 'a', direction: 'agent_to_client' })
    await s.stores.files.add(s.link.id, { id: 'f_b', name: 'b', bytes: 1, sha256: 'b', direction: 'client_to_agent' })
    assert.equal(await s.guard.checkUpload(s.link, 1), 'ok')
    await s.stores.files.add(s.link.id, { id: 'f_c', name: 'c', bytes: 1, sha256: 'c', direction: 'client_to_agent' })
    assert.equal(await s.guard.checkUpload(s.link, 1), 'exchange_total')
  } finally { await s.tmp.cleanup() }
})

test('已暂停的链接上传超限：仍返回判定，不再建第二条求助', async () => {
  const s = await setup()
  try {
    await s.guard.checkUpload(s.link, 3 * MiB)
    assert.equal(await s.guard.checkUpload(s.link, 3 * MiB), 'file_size')
    assert.equal(s.asks.length, 1)
  } finally { await s.tmp.cleanup() }
})
