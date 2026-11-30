import type { LinkLimits } from './link.js'

export interface ScenarioParam {
  key: string; label: string; required: boolean; help?: string
  /** project：配置 projects 白名单的键（旧场景）；dir：目录选择器（roots、git 声明）；branch：分支，依赖 project 或 dir。 */
  type: 'project' | 'branch' | 'string' | 'select' | 'dir'
  options?: string[] // select
  depends_on?: string // branch 依赖 project 或 dir；依赖 dir 时只在所选目录是 git 仓库时出现并必填
  /** dir：可浏览的根目录，绝对路径或以 ~ 开头；realpath 不出这些根。 */
  roots?: string[]
  /** dir：required 只能选 git 仓库顶层；optional（缺省）git 仓库按分支克隆、其余目录复制；none 一律当普通目录复制。 */
  git?: 'required' | 'optional' | 'none'
}
/** 宿主动作（scenario.json 的 host_actions）：门户以宿主身份替代理执行的固定命令；eng-spec §2.6、§4.14。 */
export interface HostAction {
  /** 参数数组模板，变量同 hosted_service.command；不经 shell。 */
  command: string[]
  /** 写进任务书动作清单的一句话说明。 */
  description: string
  /** 单次执行的时限（秒），缺省 60。 */
  timeout_s?: number
  /** 输出（stdout 与 stderr 合并）截断上限（KB），缺省 16。 */
  max_output_kb?: number
}
/** 场景出站违禁词（scenario.json 的 outbound_forbidden）：规则文件的路径，可含 {scenario_dir}。 */
export interface OutboundForbidden { file: string }

export interface ScenarioManifest {
  name: string; title: string; summary: string // summary：列表里的一句话
  card: { description: string; artifacts: string[]; notes: string[] } // 场景卡片文案
  params: ScenarioParam[]
  workspace: { kind: 'git-clone'; project_param: string; branch_param: string } | { kind: 'empty-dir' }
  access?: { ro?: string[] } // 额外只读目录，可含模板变量
  runner?: { seat?: string; model?: string; effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' }
  limits?: { turn_minutes?: number } & Partial<LinkLimits> // 覆盖该场景链接的默认用量上限
  /**
   * 门户在宿主侧托管的常驻服务（如原型预览）。command 是参数数组模板，用 vars.ts 的模板变量；
   * 不经 shell；单独成项的 {allow_cidrs} 展开成多项。代理登记预览时启动，链接收回、到期或门户退出时停止。
   */
  hosted_service?: { command: string[] }
  /** 宿主动作表：键是动作名（小写字母开头，字母、数字、下划线，最长 40）。 */
  host_actions?: Record<string, HostAction>
  outbound_forbidden?: OutboundForbidden
  /** 该场景链接的求助等待语（T04）里替代配置的管理员称呼；1–8 个字，不含方括号与换行。 */
  admin_display_name?: string
  /**
   * 交付物路径（glob，相对仓库根）：这些路径下的文件即使被源仓库 .gitignore 忽略，也进合回快照、预览与合回提交；
   * 敏感模式、被清除路径与追加排除目录照样优先隐藏。缺省或为空时合回只含源仓库不忽略的文件。语法见 workspace/deliverables.ts。
   */
  deliverables?: string[]
  /**
   * 往来文件存放目录（模板，可含 {param:<键>} 与 ~，或固定绝对路径）：往来文件存到 <目录>/.tmp/transfer/<日期>-<备注名>-<链接id>/{收到,发出}。
   * 缺省时取第一个有值的 dir 或 project 参数所选目录；都没有则存在门户 data/。
   */
  transfer_dir?: string
  merge_hint?: string // 是否建议合回源仓库、合回前看什么：显示在合回确认层（核心不自动合）
}
