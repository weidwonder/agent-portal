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
  merge_hint?: string // 是否建议合回源仓库、合回前看什么：显示在合回确认层（核心不自动合）
}
