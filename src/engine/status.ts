import type { AskRecord } from '../types/ask.js'
import type { AgentStatus, ChatStatus, IsoTime, LinkRecord } from '../types/link.js'
import type { TurnState } from '../types/message.js'

export interface ChatStatusOptions {
  /** 最后一条消息的时间（含代理与系统发给对方的）；与 client.last_seen 取较晚者作为最后活动。 */
  last_message_at?: IsoTime
  /** 空闲超过它显示为已完成，默认 24 小时（配置 retention.done_after_hours）。 */
  done_after_hours?: number
}

/**
 * 对话状态（eng-spec §4.11），顺序即优先级；不看代理此刻在做什么。
 * 「已完成」只是展示，不改变链接状态或有效期；对方再说话，最后活动更新，回到对话中。
 */
export function deriveChatStatus(link: LinkRecord, now: Date, opts: ChatStatusOptions = {}): ChatStatus {
  if (link.status === 'preparing' || link.status === 'prepare_failed' || link.status === 'expired' || link.status === 'revoked') return link.status
  if (link.status === 'cleaned') return link.ended_reason === 'revoked' ? 'revoked' : 'expired'
  if (!link.client.first_seen) return 'wait'
  const times = [opts.last_message_at, link.client.last_seen].filter((t): t is string => !!t).map((t) => Date.parse(t))
  const last = Math.max(...times)
  const doneAfterMs = (opts.done_after_hours ?? 24) * 3600_000
  return now.getTime() - last <= doneAfterMs ? 'talk' : 'done'
}

/** 回合调度只在门户运行期间知道的三件事（engine/turns.ts#agentLive）。 */
export interface AgentLive {
  /** 已占到名额、正在选座与起会话，这一轮还记为空闲。 */
  starting: boolean
  /** 同时干活的代理数已到上限，等名额。 */
  queued: boolean
  /** 下一次自动重试的时刻（毫秒）；门户重启后丢失，此时为 undefined。 */
  retry_at?: number
}

export interface AgentStatusInput {
  link: LinkRecord
  asks: AskRecord[]
  turn: TurnState
  /** 队列里有待交给代理的条目。 */
  pending: boolean
  live: AgentLive
  now: Date
}

/** 代理状态（eng-spec §4.11），顺序即优先级；对话准备中、准备失败恒为未启动，已结束恒为已停止。 */
export function deriveAgentStatus(i: AgentStatusInput): AgentStatus {
  const { link, turn, live } = i
  if (link.status === 'preparing' || link.status === 'prepare_failed') return 'not_started'
  if (link.status !== 'active') return 'stopped'
  if (link.agent.runner_failed) return 'failed'
  if (link.paused) return 'paused'
  if (i.asks.some((a) => a.status === 'pending')) return 'help'
  if (link.mode === 'manual') return 'manual'
  if (link.mode === 'takeover_pending') return 'takeover_pending'
  // 排队在重试之前：只有下次重试时间已到、占不到名额时才进排队集合，这时等的是名额。
  if (live.queued && turn.phase === 'idle' && !live.starting) return 'queued'
  // 重试次数大于 0 本身不算重试中：只有这一轮还没发出、也不在起会话、且下次重试时间未到或已不可知时才算。
  if (turn.phase === 'idle' && !live.starting && i.pending && link.agent.start_failures > 0 && (live.retry_at === undefined || i.now.getTime() < live.retry_at)) return 'retry'
  if (live.starting || turn.phase === 'sending' || (turn.phase === 'idle' && i.pending)) return 'starting'
  if (turn.phase === 'running') return 'working'
  return link.agent.session_name ? 'idle' : 'not_started'
}
