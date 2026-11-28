import type { Stores } from '../store/index.js'
import { idleTurn } from '../store/turn.js'
import type { AlertCode, PortalEvent } from '../types/events.js'
import type { LinkId } from '../types/link.js'
import { withLink } from '../util/mutex.js'
import type { TurnEngine } from './turns.js'

/**
 * 告警：追加全局 events.log 与该链接的 events.jsonl，并向管理台推 alert 事件。
 * linkId 缺省表示不属于某个链接的告警。
 */
export type Alerter = (code: AlertCode, linkId: LinkId | undefined, text: string) => Promise<void>

export function createAlerter(d: { stores: Stores; emit: (e: PortalEvent) => void }): Alerter {
  return async (code, linkId, text) => {
    await d.stores.events.log('[' + code + '] ' + (linkId ?? '-') + ' ' + text)
    if (linkId) await d.stores.events.append(linkId, { kind: 'alert:' + code, text })
    d.emit({ type: 'alert', code, link_id: linkId, text })
  }
}

type Ticker = Pick<TurnEngine, 'tick'>

/**
 * 服务启动时的恢复：对每个 active 链接调一次 tick，回合状态与队列都从磁盘读。
 * 已 runner_failed 的链接由 tick 直接跳过——失败后重启不自动重试，等管理员「重试」。
 */
export async function recoverActiveLinks(d: { stores: Stores; engine: Ticker }): Promise<void> {
  const links = await d.stores.links.list()
  await Promise.all(links.filter((l) => l.status === 'active').map((l) => d.engine.tick(l.id)))
}

/**
 * 管理员「重试」：清除 runner_failed 与失败计数；停在 sent 的批次（核验失败时）退回 pending，
 * 回合置空闲，然后立即调度。批次可能已被代理收到，重发换来的是不丢消息。
 */
export async function retryRunner(d: { stores: Stores; engine: Ticker }, id: LinkId): Promise<void> {
  await withLink(id, async () => {
    const link = await d.stores.links.get(id)
    if (!link) return
    const turn = await d.stores.turn.get(id)
    const stuck = new Set(turn.item_ids)
    const items = await d.stores.queue.read(id)
    let changed = false
    for (const it of items) {
      if (it.status === 'sent' && (stuck.has(it.id) || turn.phase === 'idle')) { it.status = 'pending'; delete it.batch_id; changed = true }
    }
    if (changed) await d.stores.queue.save(id, items)
    await d.stores.turn.save(id, { ...idleTurn(), delivered_round: turn.delivered_round })
    await d.stores.links.update(id, (l) => { l.agent.runner_failed = false; l.agent.start_failures = 0 })
    await d.stores.events.append(id, { kind: 'runner_retry', text: '管理员重试起会话' })
  })
  await d.engine.tick(id)
}
