import { createIds } from '../../src/util/ids.js'
import { createStores } from '../../src/store/index.js'
import type { EngineDeps } from '../../src/engine/asks.js'
import type { PortalEvent } from '../../src/types/events.js'
import type { LinkRecord } from '../../src/types/link.js'
import { FakeClock } from './fakeClock.js'
import { sampleLink } from './sampleLink.js'
import { makeTmp } from './tmpData.js'

/** S3 引擎测试的共用环境：假时钟、真实存储（临时目录）、事件与 tick 调用的记录。 */
export async function makeEnv(linkOver: Partial<LinkRecord> = {}) {
  const tmp = await makeTmp('s3')
  const clock = new FakeClock()
  const stores = createStores(tmp.dir, clock)
  const events: PortalEvent[] = []
  const ticks: string[] = []
  const link = await stores.links.create(sampleLink(linkOver))
  const deps: EngineDeps = {
    stores, clock, ids: createIds(), emit: (e) => { events.push(e) }, tick: async (id) => { ticks.push(id) },
    adminName: async () => '小王', adminDisplayName: () => undefined, forbiddenHits: () => [], scanText: async (_l, t) => t, limits: { ask_reminder_minutes: 10, ask_escalate_minutes: 30, takeover_idle_minutes: 30 },
  }
  return { tmp, clock, stores, events, ticks, link, deps }
}
/** 让已发起的异步读写（等待者的登记）真实落地；假时钟不会推进真实 IO。 */
export const settle = (): Promise<void> => new Promise((r) => { setTimeout(r, 30) })
export const sampleRequest = () => ({
  reason: '数据库连不上。', verb: '确认' as const, matter: '要不要重建索引！', background: '背景', tried: ['重启'],
  questions: [{ header: '怎么办', question: '选一个', kind: 'single' as const, options: [{ label: '是', description: '重建' }, { label: '否', description: '不建' }] }],
})
