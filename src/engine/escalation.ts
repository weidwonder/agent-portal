import { withLink } from '../util/mutex.js'
import type { AskRecord } from '../types/ask.js'
import type { LinkRecord } from '../types/link.js'
import { T } from '../guard/texts.js'
import { raiseAlert, type EngineDeps } from './asks.js'

export type EscalationDeps = Pick<EngineDeps, 'stores' | 'clock' | 'emit' | 'limits'> & {
  /** 同一个每分钟定时器上挂的其他检查（预览复测、到期执行等），由各自模块提供。 */
  extra?: Array<() => Promise<void>>
}

const MIN = 60_000

async function sayHold(deps: EscalationDeps, link: LinkRecord, ask: AskRecord, text: string): Promise<void> {
  await deps.stores.messages.append(link.id, { role: 'agent', kind: 'hold', text, file_ids: [], client_visible: true, takeover: false, ask_id: ask.id })
  deps.emit({ type: 'message', link_id: link.id })
}

async function checkAsks(deps: EscalationDeps, link: LinkRecord, now: number): Promise<void> {
  const { stores, limits } = deps
  for (const ask of await stores.asks.list(link.id)) {
    if (ask.status !== 'pending') continue
    const nowIso = new Date(now).toISOString()
    if (!ask.escalated_at && now - Date.parse(ask.ts) >= limits.ask_escalate_minutes * MIN) {
      await stores.asks.update(link.id, ask.id, (a) => { a.escalated_at = nowIso })
      await raiseAlert(deps, 'ask_unanswered', link.id, '求助超过 ' + limits.ask_escalate_minutes + ' 分钟无人答复：' + ask.reason)
      if (ask.origin === 'agent') await sayHold(deps, link, ask, T.T06)
      continue
    }
    if (ask.origin === 'agent' && ask.hold_sent_at && !ask.escalated_at) {
      const base = Date.parse(ask.reminder_sent_at ?? ask.hold_sent_at)
      if (now - base >= limits.ask_reminder_minutes * MIN) {
        await stores.asks.update(link.id, ask.id, (a) => { a.reminder_sent_at = nowIso })
        await sayHold(deps, link, ask, T.T05)
      }
    }
  }
}

async function checkTakeover(deps: EscalationDeps, link: LinkRecord, now: number): Promise<void> {
  const t = link.takeover
  if (link.mode !== 'manual' || !t) return
  const idleMs = deps.limits.takeover_idle_minutes * MIN
  const lastAdmin = Date.parse(t.last_admin_at ?? t.since)
  if (now - lastAdmin < idleMs) return
  const reminded = t.idle_reminded_at ? Date.parse(t.idle_reminded_at) : undefined
  if (reminded !== undefined && reminded > lastAdmin && now - reminded < idleMs) return
  await deps.stores.links.update(link.id, (l) => { if (l.takeover) l.takeover.idle_reminded_at = new Date(now).toISOString() })
  await raiseAlert(deps, 'takeover_idle', link.id, '接管已超过 ' + deps.limits.takeover_idle_minutes + ' 分钟没有管理员动作，请回复或交还')
}

/** 兜底定时器的一次检查：求助补发与升级提醒、接管闲置提醒，再依次跑 extra。 */
export async function escalationPass(deps: EscalationDeps): Promise<void> {
  const now = deps.clock.now().getTime()
  for (const l of await deps.stores.links.list()) {
    if (l.status !== 'active') continue
    await withLink(l.id, async () => {
      const cur = await deps.stores.links.get(l.id)
      if (!cur || cur.status !== 'active') return
      await checkAsks(deps, cur, now)
      await checkTakeover(deps, cur, now)
    })
  }
  for (const f of deps.extra ?? []) await f()
}

/** 启动每分钟一次的兜底定时器（经 Clock 注入）；上一次未跑完时下一次排队等它，不并发。返回停止函数。 */
export function startEscalationTimer(deps: EscalationDeps): () => void {
  let stopped = false
  let cancel = (): void => {}
  let chain: Promise<void> = Promise.resolve()
  const arm = (): void => {
    cancel = deps.clock.setTimer(() => {
      if (stopped) return
      arm()
      chain = chain.then(() => escalationPass(deps)).catch((e: unknown) => {
        void raiseAlert(deps, 'config_reload_failed', undefined, '兜底定时器出错：' + String(e)).catch(() => {})
      })
    }, MIN)
  }
  arm()
  return () => { stopped = true; cancel() }
}
