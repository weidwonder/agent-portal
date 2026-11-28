import type { LinkLimits } from './link.js'

export interface ScenarioParam {
  key: string; label: string; required: boolean; help?: string
  type: 'project' | 'branch' | 'string' | 'select'
  options?: string[] // select
  depends_on?: string // branch 依赖 project
}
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
  /**
   * 交付物路径（glob，相对仓库根）：这些路径下的文件即使被源仓库 .gitignore 忽略，也进合回快照、预览与合回提交；
   * 敏感模式、被清除路径与追加排除目录照样优先隐藏。缺省或为空时合回只含源仓库不忽略的文件。语法见 workspace/deliverables.ts。
   */
  deliverables?: string[]
  merge_hint?: string // 是否建议合回源仓库、合回前看什么：显示在合回确认层（核心不自动合）
}
