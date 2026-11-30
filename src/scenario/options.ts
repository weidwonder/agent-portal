import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { resolveDirParam } from '../workspace/dirs.js'
import type { PortalConfig } from '../types/config.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { ValidationError } from '../util/errors.js'

/**
 * 源仓库 refs/heads 下的分支名，按字典序。路径不是 git 仓库或 git 失败时抛错。
 * GIT_CEILING_DIRECTORIES 设为路径的父目录：仓库内的子目录或外层仓库里的普通目录不会被当成仓库。
 * 同步执行：校验函数 validateParams 是同步的，且 for-each-ref 只读本地引用。
 */
export function listBranches(repoPath: string): string[] {
  const out = execFileSync('git', ['-C', repoPath, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: dirname(resolve(repoPath)) },
  })
  return out.split('\n').filter(Boolean).sort()
}

/**
 * 管理台下拉选项：project 取配置白名单的键；branch 取 ctx 里所依赖项目或目录的分支（未选、不可读、所选目录不是 git 仓库时为空）；
 * select 取场景声明的 options；dir、string 没有选项（目录经 listDirs 浏览）。参数名不在场景里抛 ValidationError。
 */
export function scenarioOptions(m: ScenarioManifest, param: string, ctx: Record<string, string>, cfg: PortalConfig): string[] {
  const p = m.params.find((x) => x.key === param)
  if (!p) throw new ValidationError(['unknown param: ' + param])
  if (p.type === 'project') return Object.keys(cfg.projects)
  if (p.type === 'select') return p.options ?? []
  if (p.type === 'branch') {
    const project = p.depends_on ? ctx[p.depends_on] : undefined
    const dep = p.depends_on ? m.params.find((x) => x.key === p.depends_on) : undefined
    let path: string | undefined
    if (dep?.type === 'dir') {
      const d = project ? resolveDirParam(cfg, dep, project) : undefined
      path = d !== undefined && d.ok && d.git ? d.path : undefined
    } else path = project !== undefined && Object.hasOwn(cfg.projects, project) ? cfg.projects[project].path : undefined
    if (path === undefined) return []
    try { return listBranches(path) } catch { return [] }
  }
  return []
}
