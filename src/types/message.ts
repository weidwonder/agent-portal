import type { IsoTime } from './link.js'

export type MsgRole = 'client' | 'agent' | 'admin' | 'system'
export type MsgKind = 'chat' | 'hold' | 'file' | 'event' | 'sync'
export interface MessageRecord {
  from_ip?: string; from_host?: string // role=client 时：来自哪台电脑
  seq: number; ts: IsoTime; role: MsgRole; kind: MsgKind; text: string
  file_ids: string[]
  client_visible: boolean // agent 与 admin 角色对客户端都表现为 role='agent'
  takeover: boolean // 发生在接管期间
  turn?: number; ask_id?: string
  session?: string // 写下 turn 的会话名：运行器的回合号按会话各自从 1 数起，turn 只在同一会话内有意义；旧记录缺省
}
export interface FileRecord {
  id: string; name: string; bytes: number; sha256: string; ts: IsoTime
  direction: 'agent_to_client' | 'client_to_agent'
  note?: string; dup_of?: string; deleted_at?: IsoTime // deleted_at：本体已删除，记录保留
  workspace_path?: string // client_to_agent：代理看到的 inbox 路径（往来文件在 transfer 目录时没有此项）
  path?: string // 本体的绝对路径（在链接的 transfer 目录里）；缺省表示本体在门户 data/links/<id>/files
}
export type QueueKind = 'chat' | 'admin_say' | 'external_event' | 'sync'
export interface QueueItem {
  id: string; ts: IsoTime; kind: QueueKind; text: string; file_ids: string[]
  msg_seq?: number; deliver_reply: boolean
  dedupe_key?: string // external_event：同键的待发事件合并为一条
  /** 门户给代理的单独回合要求：带此标记的条目独占一个回合，其余待发条目留在队列等下一回合。 */
  solo?: 'rewrite' | 'resend'
  status: 'pending' | 'sent' | 'done' | 'folded'; batch_id?: string
}
export interface TurnState {
  phase: 'idle' | 'sending' | 'running'
  batch_id?: string; item_ids: string[]; deliver_reply: boolean
  round_before: number; sent_at?: IsoTime; verify_deadline?: IsoTime; resend_done: boolean
  delivered_round: number // delivered_session 这个会话已交付的最大回合号
  delivered_session?: string // delivered_round 所属的会话名；与当前会话不同时已交付号按 0 算（engine/turns.ts#deliveredRound），旧 turn.json 缺省
  blocked?: 'runner_failed'
}
export interface ArtifactRecord {
  id: string; kind: 'preview' | 'file'; title: string; note: string; registered_at: IsoTime
  url?: string; port?: number; reachable?: boolean
  last_probe_at?: IsoTime
  file_id?: string
  path_rel?: string // register --path 登记的相对路径（仅展示）
}
