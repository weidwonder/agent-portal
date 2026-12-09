import type { RunnerKind } from './link.js'

export interface RunnerStartSpec {
  link_id: string
  task_text: string // 通用说明 + 场景 instruction + 首批消息（已含信封）
  task_file: string // task_text 的落盘副本，运行器按 --task-file 传递
  cwd: string; confine_rw: string[]; confine_ro: string[]; guard_file: string; global_file: string
  allow_inbound: string[] // 每项 '<预览端口>@<CIDR>'，每个配置网段一条
  seat: string; model?: string; effort?: string // seat 必填：dwc 没有默认席位
  unconfined?: boolean // 仅自测链接且配置允许
}
/** name：会话名，同一链接上不得复用——已交付进度按会话名区分（engine/turns.ts#deliveredRound）。 */
export interface RunnerRef { kind: RunnerKind; name: string; log_path?: string; inbox_dir?: string /* dwc 运行器：超长消息落盘的工作区收件目录 */ }
export interface TurnSnapshot {
  state: 'running' | 'idle' | 'failed' | 'gone'
  round: number // 会话已完成的回合数，单调不减
  reply: string | null // 最近一个已完成回合的完整回复
  /** 最近一个已完成回合的结束时刻（Unix 秒）；运行器不提供时缺省。核心据此识别「round 涨了但回合其实没跑」的旧结果。 */
  ended_at?: number
  log_path?: string; detail?: string
}
export interface RunnerCapabilities { hardConfine: boolean; resume: boolean; inbound: boolean }
export interface Runner {
  readonly kind: RunnerKind
  readonly capabilities: RunnerCapabilities
  /** 起会话并开始首个回合；非限定能力满足时抛 RunnerRefused。 */
  start(spec: RunnerStartSpec): Promise<RunnerRef>
  /** 仅在回合空闲时由核心调用。 */
  send(ref: RunnerRef, text: string): Promise<void>
  poll(ref: RunnerRef): Promise<TurnSnapshot>
  stop(ref: RunnerRef): Promise<void>
}
export type RunnerRefusedCode = 'confine_unavailable' | 'guard_unavailable' | 'inbound_unavailable' | 'output_unverified'
export class RunnerRefused extends Error {
  code: RunnerRefusedCode
  constructor(code: RunnerRefusedCode, message?: string) {
    super(message ?? 'runner refused: ' + code)
    this.name = 'RunnerRefused'
    this.code = code
  }
}
