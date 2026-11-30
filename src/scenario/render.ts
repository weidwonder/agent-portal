import type { PortalConfig } from '../types/config.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { ValidationError } from '../util/errors.js'
import { resolveDirParam, type ResolvedDir } from '../workspace/dirs.js'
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
 * 检查：未声明的参数、必填缺失、project 在配置白名单内、dir 在场景声明的 roots 之内（git 为 required 时须是仓库顶层）、
 * branch 在所依赖仓库的 refs/heads 内（依赖 dir 时只在所选目录是 git 仓库时必填，否则不得提交）、select 取值在 options 内。
 */
export function validateParams(m: ScenarioManifest, params: Record<string, string>, cfg: PortalConfig): string[] {
  const errors: string[] = []
  const declared = new Set(m.params.map((p) => p.key))
  for (const k of Object.keys(params)) if (!declared.has(k)) errors.push('unknown param: ' + k)
  const dirs = new Map<string, ResolvedDir>()
  for (const p of m.params) {
    const v = params[p.key]
    if (p.type === 'dir' && v !== undefined && v !== '') dirs.set(p.key, resolveDirParam(cfg, p, v))
  }
  for (const p of m.params) {
    const v = params[p.key]
    const dep = p.type === 'branch' && p.depends_on ? m.params.find((x) => x.key === p.depends_on) : undefined
    if (dep?.type === 'dir') {
      const d = dirs.get(dep.key)
      if (d === undefined || !d.ok) continue // 目录缺失或不合法：目录参数自己已报错
      const empty = v === undefined || v === ''
      if (!d.git) { if (!empty) errors.push('param ' + p.key + ': not applicable, ' + d.path + ' is not a git repository'); continue }
      if (empty) { errors.push('missing required param: ' + p.key); continue }
      let branches: string[]
      try { branches = listBranches(d.path) } catch { errors.push('param ' + p.key + ': ' + d.path + ' is not a readable git repository'); continue }
      if (!branches.includes(v)) errors.push('param ' + p.key + ': branch not found in ' + d.path + ': ' + v)
      continue
    }
    if (v === undefined || v === '') {
      if (p.required) errors.push('missing required param: ' + p.key)
      continue
    }
    if (p.type === 'dir') {
      const d = dirs.get(p.key)
      if (d !== undefined && !d.ok) errors.push('param ' + p.key + ': ' + d.reason)
    } else if (p.type === 'project') {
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
