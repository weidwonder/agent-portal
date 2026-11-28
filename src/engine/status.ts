import type { AskRecord } from '../types/ask.js'
import type { DisplayStatus, IsoTime, LinkRecord } from '../types/link.js'
import type { TurnState } from '../types/message.js'

export interface StatusOptions {
  /** 最后一条消息的时间；与 client.last_seen 取较晚者作为最后活动。 */
  last_message_at?: IsoTime
  /** 空闲超过它显示为已完成，默认 24 小时（配置 retention.done_after_hours）。 */
  done_after_hours?: number
}

/**
 * 管理台徽章推导（eng-spec §4.11），顺序即优先级。
 * 「已完成」只是展示，不改变链接状态或有效期；对方再说话，最后活动更新，徽章回到对话中。
 */
export function deriveDisplayStatus(link: LinkRecord, asks: AskRecord[], turn: TurnState, now: Date, opts: StatusOptions = {}): DisplayStatus {
  if (link.status === 'preparing' || link.status === 'prepare_failed' || link.status === 'expired' || link.status === 'revoked') return link.status
  if (link.status === 'cleaned') return link.ended_reason === 'revoked' ? 'revoked' : 'expired'
  if (link.paused || asks.some((a) => a.status === 'pending')) return 'help'
  if (turn.phase === 'sending' || turn.phase === 'running') return 'work'
  if (!link.client.first_seen) return 'wait'
  const times = [opts.last_message_at, link.client.last_seen].filter((t): t is string => !!t).map((t) => Date.parse(t))
  const last = Math.max(...times)
  const doneAfterMs = (opts.done_after_hours ?? 24) * 3600_000
  return now.getTime() - last <= doneAfterMs ? 'talk' : 'done'
}
