import { execFileSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { PortalConfig } from '../types/config.js'
import type { ScenarioManifest, ScenarioParam } from '../types/scenario.js'
import { matchesSensitive } from './sensitive.js'

/** 单个目录最多返回的子目录条数；超出时按名称排序截断并标出 truncated。 */
export const DIR_LIST_LIMIT = 500

const real = (p: string): string | null => { try { return realpathSync(p) } catch { return null } }

/** dir 参数的 git 声明，缺省 optional。 */
export const gitModeOf = (p: ScenarioParam): 'required' | 'optional' | 'none' => p.git ?? 'optional'

/** 展开 ~、取 realpath、去重，不存在的根略去。 */
export function expandRoots(roots: string[] | undefined): string[] {
  const out: string[] = []
  for (const r of roots ?? []) {
    const abs = r === '~' ? homedir() : r.startsWith('~/') ? join(homedir(), r.slice(2)) : r
    if (!isAbsolute(abs)) continue
    const rp = real(abs)
    if (rp !== null && !out.includes(rp)) out.push(rp)
  }
  return out
}

/** p 等于 root 或在 root 之内（两者都已是 realpath）。 */
export const within = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep)

/** 某一层目录名不可浏览：点开头、node_modules、命中 sensitive_patterns（按目录匹配）。 */
export function hiddenName(name: string, cfg: PortalConfig): boolean {
  return name.startsWith('.') || name === 'node_modules' || matchesSensitive(name + '/_', cfg.sensitive_patterns)
}

/** 目录 p 的顶层就是 git 仓库：.git 在 p 自身，不向上找（GIT_CEILING_DIRECTORIES，同 listBranches）。 */
export function isRepoTop(p: string): boolean {
  try {
    execFileSync('git', ['-C', p, 'rev-parse', '--git-dir'], {
      stdio: ['ignore', 'ignore', 'ignore'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CEILING_DIRECTORIES: dirname(resolve(p)) },
    })
    return true
  } catch { return false }
}

/** rp（realpath）所在的根：在某个根之内，且根之下每一层目录名都可浏览；否则 null。 */
function browsableRoot(cfg: PortalConfig, roots: string[], rp: string): string | null {
  for (const root of roots) {
    if (!within(root, rp)) continue
    const rel = rp === root ? '' : rp.slice(root.length + 1)
    if (rel.split(sep).filter(Boolean).every((seg) => !hiddenName(seg, cfg))) return root
  }
  return null
}

export type ResolvedDir = { ok: true; path: string; git: boolean } | { ok: false; reason: string }

/**
 * dir 参数的值 → 真实目录。须是绝对路径，realpath 后在该参数 roots 之内、沿途目录名可浏览、是目录；
 * git 为 required 时还须是 git 仓库顶层。返回的 git 表示按 git 仓库处理（git 为 none 时恒为 false）。
 */
export function resolveDirParam(cfg: PortalConfig, p: ScenarioParam, value: string): ResolvedDir {
  if (!isAbsolute(value)) return { ok: false, reason: 'directory must be an absolute path: ' + value }
  const rp = real(value)
  if (rp === null) return { ok: false, reason: 'directory does not exist: ' + value }
  if (browsableRoot(cfg, expandRoots(p.roots), rp) === null) return { ok: false, reason: 'directory is outside the allowed roots or not browsable: ' + value }
  try { if (!statSync(rp).isDirectory()) return { ok: false, reason: 'not a directory: ' + value } } catch { return { ok: false, reason: 'directory does not exist: ' + value } }
  const mode = gitModeOf(p)
  const git = mode !== 'none' && isRepoTop(rp)
  if (mode === 'required' && !git) return { ok: false, reason: 'not a git repository top level: ' + value }
  return { ok: true, path: rp, git }
}


export type ResolvedSource = { ok: true; path: string; git: boolean } | { ok: false; reason: string }

/**
 * git-clone 场景的来源目录：workspace.project_param 指向 dir 参数时按目录解析（git 仓库克隆、普通目录复制），
 * 指向 project 参数时取配置 projects 登记的仓库（旧场景，恒为 git）。
 */
export function resolveSource(cfg: PortalConfig, m: ScenarioManifest, params: Record<string, string>): ResolvedSource {
  if (m.workspace.kind !== 'git-clone') return { ok: false, reason: 'scenario has no source directory' }
  const key = m.workspace.project_param
  const p = m.params.find((x) => x.key === key)
  const v = params[key]
  if (!p || v === undefined || v === '') return { ok: false, reason: 'missing param: ' + key }
  if (p.type === 'dir') return resolveDirParam(cfg, p, v)
  if (Object.hasOwn(cfg.projects, v)) return { ok: true, path: cfg.projects[v].path, git: true }
  return { ok: false, reason: 'project not allowed: ' + v }
}

export interface DirEntry { name: string; path: string; git: boolean }
export interface DirListing {
  /** 当前目录（realpath）；列根目录时为 null。 */
  path: string | null
  /** 当前目录自身是 git 仓库顶层（git 声明为 none 时恒为 false）；列根目录时为 false。 */
  git: boolean
  /** 从根到当前目录的面包屑，第一项是根；列根目录时为空。 */
  crumbs: { name: string; path: string }[]
  entries: DirEntry[]
  truncated: boolean
}

/** 目录路径不在可浏览范围内。 */
export class OutsideRootsError extends Error {}

/**
 * 列出 dir 参数的目录下的子目录。path 缺省时列各根目录。只在 roots 之内浏览：
 * 符号链接指到所在根之外的不列、不进；点目录、node_modules、命中 sensitive_patterns 的目录不列也不进。
 * q 为名称子串过滤（不区分大小写），在截断之前生效。
 */
export async function listDirs(cfg: PortalConfig, p: ScenarioParam, path?: string, q?: string): Promise<DirListing> {
  const roots = expandRoots(p.roots)
  const flag = async (d: string): Promise<boolean> => gitModeOf(p) !== 'none' && (await lstat(join(d, '.git')).then(() => true, () => false))
  if (path === undefined || path === '') {
    const entries: DirEntry[] = []
    for (const r of roots) entries.push({ name: r, path: r, git: await flag(r) })
    return { path: null, git: false, crumbs: [], entries, truncated: false }
  }
  if (!isAbsolute(path)) throw new OutsideRootsError('path must be absolute')
  let rp: string
  try { rp = await realpath(path) } catch { throw new OutsideRootsError('path does not exist') }
  const root = browsableRoot(cfg, roots, rp)
  if (root === null || !(await stat(rp)).isDirectory()) throw new OutsideRootsError('path is outside the allowed roots')
  const crumbs = [{ name: root, path: root }]
  let acc = root
  for (const seg of (rp === root ? '' : rp.slice(root.length + 1)).split(sep).filter(Boolean)) { acc = join(acc, seg); crumbs.push({ name: seg, path: acc }) }
  const needle = (q ?? '').trim().toLowerCase()
  const names = (await readdir(rp, { withFileTypes: true })).filter((d) => !hiddenName(d.name, cfg) && (needle === '' || d.name.toLowerCase().includes(needle)))
  names.sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0))
  const entries: DirEntry[] = []
  let truncated = false
  for (const d of names) {
    let target = join(rp, d.name)
    if (d.isSymbolicLink()) {
      const t = real(target)
      if (t === null || browsableRoot(cfg, roots, t) !== root) continue
      target = t
    }
    try { if (!(await stat(target)).isDirectory()) continue } catch { continue }
    if (entries.length >= DIR_LIST_LIMIT) { truncated = true; break }
    entries.push({ name: d.name, path: target, git: await flag(target) })
  }
  return { path: rp, git: await flag(rp), crumbs, entries, truncated }
}
