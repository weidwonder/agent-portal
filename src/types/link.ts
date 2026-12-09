/** 链接、用量与标识类型（eng-spec §2.2、§2.3）。 */
export type LinkId = string
export type Token = string
export type IsoTime = string // ISO-8601 UTC
export type LinkStatus = 'preparing' | 'prepare_failed' | 'active' | 'expired' | 'revoked' | 'cleaned'
/** 可以彻底删除的状态：已结束（含工作区已按保留期清理的 cleaned）或准备失败的链接；进行中（active、preparing）不在内。 */
export const PURGEABLE_STATUSES = ['revoked', 'expired', 'prepare_failed', 'cleaned'] as const
export type PurgeableStatus = (typeof PURGEABLE_STATUSES)[number]
export const isPurgeable = (s: string): s is PurgeableStatus => (PURGEABLE_STATUSES as readonly string[]).includes(s)
/** daily_turns 为 null 或缺省表示不限每日回合数；其余三项必填正整数。 */
export interface LinkLimits { daily_turns: number | null; disk_mb: number; file_mb: number; exchange_mb: number }
export type Mode = 'auto' | 'takeover_pending' | 'manual'
export type RunnerKind = 'dwc' | 'claude' | 'fake'
/** 管理台的对话状态（对方那一侧走到哪了），由 engine/status.ts#deriveChatStatus 推导。 */
export type ChatStatus = 'preparing' | 'prepare_failed' | 'expired' | 'revoked' | 'wait' | 'talk' | 'done'
/** 管理台的代理状态（代理此刻在做什么），由 engine/status.ts#deriveAgentStatus 推导；顺序即优先级。 */
export type AgentStatus =
  | 'failed' | 'paused' | 'help' | 'manual' | 'takeover_pending' | 'retry' | 'queued' | 'starting' | 'working' | 'idle' | 'not_started' | 'stopped'
export type UsageLimit = 'daily_turns' | 'disk' | 'file_size' | 'exchange_total'

export interface LinkRecord {
  id: LinkId; token: Token; agent_key: string
  scenario: string; params: Record<string, string>
  exclude_paths: string[] // 建链接时追加的排除目录
  removed_paths: string[] // 克隆后实际删除的敏感与排除路径（合回时不参与提交）
  limits: LinkLimits // 本链接生效的用量上限（默认取配置，建链接可覆盖）
  envelope_tag: string // 6 位十六进制随机暗号，对方不知道
  label: string // 「给谁」
  ttl_days: 1 | 7 | 14 | 30
  created_at: IsoTime; expires_at: IsoTime
  ended_at?: IsoTime; ended_reason?: 'expired' | 'revoked'; cleanup_at?: IsoTime
  stop_pending?: boolean // 到期或收回时会话没能停下：生命周期检查每分钟重试，停下后清除
  status: LinkStatus; mode: Mode
  runner: RunnerKind; self_test: boolean; seat?: string // seat：起会话前选定，续聊沿用；从未完成过回合的会话结束时随会话名一起丢弃、下次重新选
  paused?: { reason: UsageLimit; at: IsoTime; ask_id: string }
  preview_port: number
  /** 预览密钥（base64url）：开启 preview_proxy 时对方经 /pv/<预览密钥>/ 访问预览。建链接时生成；本字段出现之前建的链接在开启 preview_proxy 的门户启动时补上。 */
  preview_key?: string
  workspace?: { root: string; repo?: string; inbox: string; preview: string; base_branch?: string; base_commit?: string; project?: string
    /** 源目录的真实路径（prepare 时解析）与来源类型：git 仓库克隆，普通目录复制。旧记录没有这两项，按 git 处理。 */
    source?: string; source_kind?: 'git' | 'copy'
    /** 往来文件目录（往来文件存在 <root>/.tmp/transfer/ 下而不是门户 data/）；旧记录与没有解析出目录的场景没有此项。git_unignored：root 是 git 仓库且没忽略 .tmp/transfer。 */
    transfer?: { root: string; dir: string; in: string; out: string; git_unignored?: boolean } }
  agent: {
    session_name?: string; started_at?: IsoTime; turns: number; resumes: number; running_ms: number
    last_turn_at?: IsoTime; start_failures: number; runner_failed: boolean
    log_path?: string // 运行器会话日志路径（详情页日志抽屉读它的尾部）
    /** 首个回合完成前代理第一次发话、发文件、求助或跑宿主动作的时刻；有它时首个回合前失败的会话不丢弃（engine/turns.ts#handleRunnerFailure）。 */
    acted_at?: IsoTime
  }
  /** ip：第一次业务请求的来源；ips_seen 最近 20 个不同来源。 */
  client: { first_seen?: IsoTime; last_seen?: IsoTime; ip?: string; host_name?: string; user_agent?: string; ips_seen: string[] }
  ip_lock: { locked: boolean; ip?: string; at?: IsoTime }
  takeover?: { since: IsoTime; from_seq: number; last_admin_at?: IsoTime; idle_reminded_at?: IsoTime }
  prepare_error?: string
  /** 场景进度面板：代理或宿主动作用 PUT /agent/status 覆盖式上报；未上报时没有此字段。 */
  progress?: { lines: string[]; updated_at: IsoTime }
  /** 出站违禁词：上一份回复命中后已追加改写要求，正在等改写后的回复。 */
  rewrite_pending?: boolean
  version: number // 每次更新 +1
}

/** 用量计数：当日回合数、日期与已暂停原因（usage.json）。date 为本地日 YYYY-MM-DD。 */
export interface UsageState { date: string; turns: number; paused_reason?: UsageLimit }
