import type { AskAnswer, AskCancelReason, AskRecord, AskRequest } from './ask.js'
import type { PortalEvent } from './events.js'
import type { AgentStatus, ChatStatus, IsoTime, LinkId, LinkLimits, LinkRecord, LinkStatus, Mode, RunnerKind, Token, UsageLimit } from './link.js'
import type { ArtifactRecord, FileRecord, MessageRecord } from './message.js'
import type { ScenarioManifest, ScenarioParam } from './scenario.js'
import type { Settings } from './config.js'
import type { DirListing } from '../workspace/dirs.js'
import type { PreviewResolveResult } from '../engine/ipguard.js'

/** 三个门面由 core/portal.ts 装配；HTTP 层只依赖这些接口。 */

export type ClientState = 'working' | 'waiting_admin' | 'paused' | 'idle'
export interface ClientFileRef { id: string; name: string; bytes: number; url?: string }
export interface ClientMessage {
  seq: number; ts: IsoTime; role: 'agent' | 'system' | 'peer'; text: string; files: ClientFileRef[]
}
export type AskPoll =
  | { status: 'pending' }
  | { status: 'answered'; answers: AskAnswer[]; client_messages: { ts: IsoTime; text: string; files: ClientFileRef[] }[] }
  | { status: 'cancelled'; reason: AskCancelReason }
export type RegisterRequest =
  | { kind: 'preview'; title: string; note: string; port: number; path?: string }
  | { kind: 'file'; title: string; note: string; file_id: string }

export interface ClientFrom { ip: string }

export interface ClientFacade {
  resolve(token: Token, ip: string): Promise<{ link: LinkRecord } | { error: 401 | 403 | 410 | 429 | 503; self_test?: boolean }>
  /** 预览代理的密钥解析（只在 preview_proxy 开启时有路由调用）；错误码含义见 engine/ipguard.ts 的 resolvePreview。 */
  resolvePreview(key: string, ip: string): Promise<PreviewResolveResult>
  /** meta 只在入口页请求带：path 是已把令牌换成占位的路径，verdict 是人 / AI 判据的结果（判据要看 ?format，只有路由层知道）。 */
  noteRequest(link: LinkRecord, ip: string, headers: Record<string, string>, entry: boolean, meta?: { path: string; verdict: 'human' | 'ai' }): Promise<void>
  hello(link: LinkRecord, hostName: string): Promise<void>
  /** from.ip 是本次请求的来源：发话记入存档，wait 与 messages 据此隐藏自己的发话、把另一台电脑的发话标为 peer。 */
  say(link: LinkRecord, text: string, fileIds: string[], from?: ClientFrom): Promise<{ seq: number }>
  /** 超时无新消息时返回空 messages 加当前 state，由路由回 204。 */
  wait(link: LinkRecord, after: number, timeoutMs: number, signal: AbortSignal, from?: ClientFrom): Promise<{ messages: ClientMessage[]; last_seq: number; state: ClientState } | null>
  messages(link: LinkRecord, after: number, limit: number, from?: ClientFrom): Promise<{ messages: ClientMessage[]; last_seq: number }>
  upload(link: LinkRecord, name: string, body: NodeJS.ReadableStream): Promise<{ id: string; name: string; bytes: number; dup_of?: string }>
  file(link: LinkRecord, fileId: string): Promise<{ path: string; name: string; bytes: number }>
  entryDocument(link: LinkRecord, kind: 'md' | 'html'): Promise<string>
}

export interface AgentFacade {
  resolve(key: string): Promise<LinkRecord | null>
  /** 校验失败抛 ValidationError。 */
  ask(link: LinkRecord, req: AskRequest): Promise<{ ask_id: string; hold_sent: boolean }>
  awaitAsk(link: LinkRecord, askId: string, waitMs: number, signal: AbortSignal): Promise<AskPoll>
  say(link: LinkRecord, text: string): Promise<{ seq: number }>
  sendFile(link: LinkRecord, name: string, note: string, body: NodeJS.ReadableStream): Promise<{ id: string; bytes: number; sha256: string }>
  registerArtifact(link: LinkRecord, req: RegisterRequest): Promise<{ id: string; url?: string; reachable?: boolean }>
  postEvent(link: LinkRecord, ev: { title: string; text: string; dedupe_key?: string }): Promise<{ queued: boolean; merged: boolean }>
  /** 执行场景声明的宿主动作。链接非 active 抛 410，未声明抛 404，超频抛 429。 */
  runAction(link: LinkRecord, name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<{ exit_code: number | null; output: string; timed_out?: true }>
  /** 覆盖式保存场景进度面板（≤20 行、≤2 KB）；空数组清除。校验失败抛 ValidationError。 */
  setStatus(link: LinkRecord, lines: string[]): Promise<{ lines: number }>
  /** 给管理员的提醒：写 events.log、推管理台与系统通知（告警码 scenario_notice）；每链接每分钟 6 条。 */
  notice(link: LinkRecord, text: string): Promise<{ ok: true }>
}

export interface ScenarioCard {
  name: string; title: string; summary: string; card: ScenarioManifest['card']; params: ScenarioParam[]
}
export interface CreateLinkRequest {
  scenario: string; params: Record<string, string>; label: string; ttl_days: 1 | 7 | 14 | 30
  runner: RunnerKind; exclude_paths?: string[]; limits?: Partial<LinkLimits>; self_test?: boolean
  /** 管理台每次创建生成的去重编号：同一个编号并发或重发只建一条链接。 */
  request_id?: string
}
/** 管理台一览行（eng-spec §3.3 GET /links）。 */
export interface LinkRow {
  id: LinkId; label: string
  client: { ip?: string; host_name?: string }
  ip_lock: LinkRecord['ip_lock']
  scenario: string; params: Record<string, string>
  chat_status: ChatStatus
  agent_status: AgentStatus
  /** 代理状态的附带信息，只给当前取值用得上的几项。 */
  agent_info: AgentInfo
  /** 链接本身的状态（显示状态里的已过期、已收回也含已清理的链接）；管理台据此判断能否彻底删除。 */
  status: LinkStatus
  created_at: IsoTime
  last_activity?: IsoTime
  expires_in_days: number
  self_test: boolean; mode: Mode; paused?: LinkRecord['paused']
  /** 超出并发上限、首条消息在排队等名额。 */
  queued: boolean
  /** 场景进度面板第一行；未上报时缺省。 */
  progress_first?: string
  /** 发给对方的链接地址（同新建链接成功后的 url）；只在管理端返回。 */
  url: string
}
/**
 * 代理状态的附带信息（PRD 2026-12-09 管理台两项状态 §信息项）；每项只在对应取值下出现。
 * retry：重试中，attempt 是即将进行的第几次自动重试（= 已失败次数），total 是共几次；next_at 缺省表示门户重启后已不可知（即将重试）。
 * error：重试中与没起来时最近一次失败的说明与时间（取自该链接事件日志）；取不到时缺省，管理台写「原因未记录」。
 */
export interface AgentInfo {
  retry?: { attempt: number; total: number; next_at?: IsoTime }
  error?: { text: string; at: IsoTime }
  /** 干活中：本轮发出时间。 */
  turn_sent_at?: IsoTime
  /** 空闲：上一轮结束时间。 */
  last_turn_at?: IsoTime
  /** 等管理员回答：待答求助条数。 */
  pending_asks?: number
  /** 已暂停：哪一项上限。 */
  paused_reason?: UsageLimit
  /** 已接管、待接管：接管开始时间。 */
  takeover_since?: IsoTime
  /** 待接管且这一轮已中断（回合回到空闲）：接管要等取消接管后才会重新处理。 */
  takeover_interrupted?: true
}
/** 宿主动作留痕：详情页「动作记录」一行（输入原文在内）。 */
export interface ActionLogEntry { ts: string; action: string; exit_code: number | null; ms: number; input_bytes: number; output_bytes: number; input: string }
/** 详情页可用的操作开关。 */
export interface LinkActions {
  extend: boolean; restore: boolean; revoke: boolean; retry_prepare: boolean; unpause: boolean
  takeover: boolean; cancel_takeover: boolean; release: boolean; ip_lock: boolean; merge_back: boolean
  /** 可以彻底删除：已收回、已过期或准备失败。 */
  purge: boolean
}
/** 批量彻底删除的结果。 */
export interface PurgeResult {
  deleted: { id: LinkId; label: string }[]
  failed: { id: LinkId; label: string; reason: string }[]
}
export interface LinkDetail {
  link: LinkRecord
  messages: MessageRecord[]
  session: { name?: string; started_at?: IsoTime; turns: number; resumes: number; running_ms: number; runner_failed: boolean; log_path?: string }
  artifacts: ArtifactRecord[]
  /** preview_proxy 开启时为 true（预览地址经门户 /pv/ 转发），管理台据此写预览的可见范围；关闭时没有此字段。 */
  preview_via_portal?: true
  files: FileRecord[]
  /** 往来文件实际所在目录：链接有 transfer 目录时是它，否则是门户数据目录里的 files 目录。 */
  files_dir: string
  asks: AskRecord[]
  actions: LinkActions
  chat_status: ChatStatus
  agent_status: AgentStatus
  agent_info: AgentInfo
  queued: boolean
  /** 发给对方的链接地址；只在管理端返回。 */
  url: string
  /** 最近的宿主动作记录（新的在后，至多 50 条）。 */
  action_log?: ActionLogEntry[]
}
export interface ReleasePreview { summary: string; count: number }
/** 求助列表项：求助记录加所属链接的识别信息；系统求助标 origin。 */
export interface AskView extends AskRecord { link_id: LinkId; link_label: string; link_params: Record<string, string> }
export interface MergePreview {
  files: { path: string; status: 'added' | 'modified' | 'deleted'; is_doc: boolean; /** 符号链接条目的目标文字（此时 is_doc 恒为 false）。 */ link_to?: string
    /** 源仓库的 .gitignore 默认不收录，按场景交付物声明带入（只在为 true 时出现）。 */ ignored_by_source?: true
    /** 复制来源：不在场景交付物范围内，只列出、不复制回原目录。 */ out_of_scope?: true
    /** 复制来源：原目录里这个文件在复制之后已变过（或已存在同名文件），不覆盖。 */ source_changed?: true }[]
  commits_hint: number; target_branch: string; digest: string; merge_hint?: string
  /** 没有进清单的条目（特殊文件、读取时已变化的文件）。 */
  skipped?: string[]
  /** copy：源是普通目录，确认后把范围内的文件复制回 target_dir；缺省按 git 来源处理。 */
  mode?: 'git' | 'copy'
  target_dir?: string
}

export interface AdminFacade {
  scenarios(): Promise<ScenarioCard[]>
  scenarioOptions(name: string, param: string, ctx: Record<string, string>): Promise<string[]>
  /** 目录选择器：列场景 dir 参数的某个目录下的子目录（缺省列各根目录）；不在 roots 之内、不可浏览抛 HttpError(403)，场景或参数不对 404。 */
  listDirs(scenario: string, param: string, path?: string, q?: string): Promise<DirListing>
  /** 校验失败抛 ValidationError(errors[])。 */
  createLink(req: CreateLinkRequest): Promise<{ link: LinkRecord; url: string; words: string }>
  /** scope 为 'all' 时连同一览已隐藏的、结束超过保留天数的链接一起返回（清除已结束链接用）；其余值等同缺省。 */
  listLinks(scope?: string): Promise<LinkRow[]>
  linkDetail(id: LinkId): Promise<LinkDetail>
  extend(id: LinkId, days: number): Promise<void>
  revoke(id: LinkId): Promise<void>
  retryPrepare(id: LinkId): Promise<void>
  /** 彻底删除一条已收回、已过期或准备失败的链接及其全部数据（不可恢复）；其余状态 409，不存在 404。 */
  purge(id: LinkId): Promise<void>
  /** 按状态批量彻底删除（statuses 只接受 revoked / expired / prepare_failed，否则 422）；ids 给出时只删名单内的；单条失败进 failed。 */
  purgeEnded(statuses: string[], ids?: string[]): Promise<PurgeResult>
  setIpLock(id: LinkId, locked: boolean): Promise<void>
  adminSay(id: LinkId, text: string): Promise<void>
  takeover(id: LinkId, opts: { cancelAsk: boolean }): Promise<void>
  cancelTakeover(id: LinkId): Promise<void>
  releasePreview(id: LinkId): Promise<ReleasePreview>
  release(id: LinkId, note?: string): Promise<void>
  asks(status: 'pending' | 'history'): Promise<AskView[]>
  answerAsk(askId: string, answers: AskAnswer[]): Promise<void>
  /** 撤销收回。 */
  restore(id: LinkId): Promise<void>
  deleteFile(id: LinkId, fileId: string): Promise<void>
  deleteAllFiles(id: LinkId): Promise<void>
  mergePreview(id: LinkId): Promise<MergePreview>
  /** git 来源返回源仓库里的新分支名；复制来源 branch 为空、copied 为复制回原目录的文件数。 */
  mergeBack(id: LinkId, digest: string): Promise<{ branch: string; copied?: number }>
  settings(): Promise<Settings>
  updateSettings(s: Partial<Settings>): Promise<Settings>
  subscribe(fn: (e: PortalEvent) => void): () => void
}
