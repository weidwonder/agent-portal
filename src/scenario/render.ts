import type { PortalConfig } from '../types/config.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { ValidationError } from '../util/errors.js'
import { listBranches } from './options.js'

const VARIABLE = /\{([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)?)\}/g

/**
 * 把 {名字} 换成 vars 里的值，一遍扫描、替换值不再展开。
 * vars 之外的名字一次全部报出（ValidationError）：令牌、代理密钥、管理员姓名不在 vars 里，写进模板就是错误。
 * 不符合变量名形状的花括号（JSON、空 {}）原样保留。
 */
export function renderTemplate(text: string, vars: Record<string, string>): string {
  const unknown: string[] = []
  const out = text.replace(VARIABLE, (whole, name: string) => {
    if (Object.hasOwn(vars, name)) return vars[name]
    if (!unknown.includes(name)) unknown.push(name)
    return whole
  })
  if (unknown.length > 0) throw new ValidationError(unknown.map((n) => 'unknown template variable: {' + n + '}'))
  return out
}

/**
 * 建链接时的场景参数校验，一次返回全部错误，合法返回空数组。
 * 检查：未声明的参数、必填缺失、project 在配置白名单内、branch 在该项目的 refs/heads 内（项目路径须是 git 仓库）、select 取值在 options 内。
 */
export function validateParams(m: ScenarioManifest, params: Record<string, string>, cfg: PortalConfig): string[] {
  const errors: string[] = []
  const declared = new Set(m.params.map((p) => p.key))
  for (const k of Object.keys(params)) if (!declared.has(k)) errors.push('unknown param: ' + k)
  for (const p of m.params) {
    const v = params[p.key]
    if (v === undefined || v === '') {
      if (p.required) errors.push('missing required param: ' + p.key)
      continue
    }
    if (p.type === 'project') {
      if (!Object.hasOwn(cfg.projects, v)) errors.push('param ' + p.key + ': project not allowed: ' + v)
    } else if (p.type === 'select') {
      if (!(p.options ?? []).includes(v)) errors.push('param ' + p.key + ': value not in options: ' + v)
    } else if (p.type === 'branch') {
      const project = p.depends_on ? params[p.depends_on] : undefined
      if (project === undefined || !Object.hasOwn(cfg.projects, project)) continue // 项目本身的错误已在上面报
      let branches: string[]
      try { branches = listBranches(cfg.projects[project].path) } catch {
        errors.push('param ' + p.key + ': project ' + project + ' path is not a readable git repository')
        continue
      }
      if (!branches.includes(v)) errors.push('param ' + p.key + ': branch not found in ' + project + ': ' + v)
    }
  }
  return errors
}
