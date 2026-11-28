import type { IsoTime, LinkId, UsageLimit } from './link.js'

export interface AskOption { label: string; description: string }
export interface AskQuestion {
  header: string // ≤12 字
  question: string
  kind: 'single' | 'multi' | 'free'
  options?: AskOption[] // single/multi：2–4 个；free 无
}
/** 代理提交的求助。 */
export interface AskRequest {
  reason: string // ≤60 字，填进等待语
  verb: '确认' | '处理'
  matter: string // ≤40 字，填进等待语
  background: string; tried: string[]
  questions: AskQuestion[] // 1–4 题
}
export interface AskAnswer {
  index: number
  selected: string[] // 选中的 option.label
  other?: string // 单选「其他（自己写）」
  note?: string // 补充说明（单选多选都可有）
  text?: string // free 题
}
export type AskCancelReason = 'takeover' | 'revoked' | 'expired' | 'runner_stopped'
export interface AskRecord extends AskRequest {
  id: string; ts: IsoTime
  status: 'pending' | 'answered' | 'cancelled'
  hold_text: string // 按模板生成，创建时固定
  /** escalated_at：30 分钟无人答复的二次提醒已发。 */
  hold_sent_at?: IsoTime; reminder_sent_at?: IsoTime; escalated_at?: IsoTime
  origin: 'agent' | 'system' // system：用量超限等由核心自动发起，没有等待中的命令
  system_action?: { kind: 'usage_pause'; link_id: LinkId; limit: UsageLimit }
  answers?: AskAnswer[]; answered_at?: IsoTime; cancelled_reason?: AskCancelReason
}
