import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readlink, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { MergePreview } from '../types/api.js'
import type { PortalConfig } from '../types/config.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { HttpError, ValidationError } from '../util/errors.js'
import { runGit } from './gitclone.js'
import { matchesSensitive } from './sensitive.js'

export interface MergeDeps {
  config: () => PortalConfig
  scenario: (name: string) => ScenarioManifest | undefined
}

/** merge-back 带的 digest 与当前清单不一致：清单变过，需要重新预览（对应 HTTP 409）。 */
export class MergeConflictError extends HttpError {
  readonly code = 'digest_changed'
  constructor() { super(409, 'merge preview changed, review the file list again') }
}

/** 没有可合回的改动（对应 HTTP 422，文字直接展示）。 */
export class NothingToMergeError extends ValidationError {
  readonly code = 'nothing_to_merge'
  constructor() { super(['没有可合回的改动']) }
}

const MERGEABLE: LinkRecord['status'][] = ['active', 'expired', 'revoked']
const ADD_CHUNK = 200

/** 克隆里 .git/config 的固定内容：没有 include、过滤器、fsmonitor、别名，.gitattributes 无定义可引用。 */
const FIXED_CONFIG = '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n'

const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

function target(link: LinkRecord, cfg: PortalConfig): { repo: string; source: string } {
  const repo = link.workspace?.repo
  if (!repo || !MERGEABLE.includes(link.status)) throw new Error('cannot merge: link has no usable clone (status ' + link.status + ')')
  const project = link.workspace?.project
  if (project === undefined || !Object.hasOwn(cfg.projects, project)) throw new Error('cannot merge: source project is not configured')
  return { repo, source: cfg.projects[project].path }
}

/**
 * 把克隆的 .git 重置成可信状态：配置换成固定内容，清空钩子，删属性文件与对象备用路径。
 * .git 必须是真实目录：被换成文件（gitdir: 指向别处）或符号链接时拒绝，不做任何 git 调用。
 */
async function scrub(repo: string): Promise<void> {
  const gitDir = join(repo, '.git')
  const st = await lstat(gitDir).catch(() => null)
  if (!st || !st.isDirectory()) throw new Error('cannot merge: .git is not a git directory')
  await writeFile(join(gitDir, 'config'), FIXED_CONFIG)
  await rm(join(gitDir, 'hooks'), { recursive: true, force: true })
  await mkdir(join(gitDir, 'hooks'))
  await rm(join(gitDir, 'info', 'attributes'), { force: true })
  await rm(join(gitDir, 'objects', 'info', 'alternates'), { force: true })
}

interface Change { path: string; status: 'added' | 'modified' | 'deleted' }

/** 解析 status --porcelain=v1 -z；重命名拆成新路径 added 与旧路径 deleted，嵌套仓库目录项（以 / 结尾）忽略。 */
function parseStatus(out: string): Change[] {
  const parts = out.split('\0')
  const changes: Change[] = []
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i]
    if (e.length < 4) continue
    const xy = e.slice(0, 2)
    const path = e.slice(3)
    const renamed = xy.includes('R') || xy.includes('C')
    if (renamed) {
      const old = parts[++i]
      if (xy.includes('R') && old) changes.push({ path: old, status: 'deleted' })
    }
    if (path.endsWith('/')) continue
    const status = xy === '??' || xy.includes('A') || renamed ? 'added' : xy.includes('D') ? 'deleted' : 'modified'
    changes.push({ path, status })
  }
  return changes
}

async function contentHash(repo: string, c: Change): Promise<string> {
  if (c.status === 'deleted') return 'deleted'
  const full = join(repo, c.path)
  const st = await lstat(full).catch(() => null)
  if (!st) return 'deleted'
  if (st.isSymbolicLink()) return sha256('link:' + (await readlink(full)))
  return sha256(await readFile(full))
}

async function sourceHasBranch(source: string, name: string): Promise<boolean> {
  try { await runGit(source, ['show-ref', '--verify', '--quiet', 'refs/heads/' + name]); return true } catch { return false }
}

async function freeBranchName(source: string, linkId: string): Promise<string> {
  const base = 'portal/' + linkId
  let name = base
  for (let k = 1; await sourceHasBranch(source, name); k++) name = base + '-' + k
  return name
}

/**
 * 合回预览：相对克隆当前 HEAD 的改动清单（先 scrub）。被清除路径、敏感模式与追加排除目录下的条目不出现，
 * 因而也不会进提交。digest 由「路径:内容哈希」排序后取哈希，内容一变就变。
 */
export async function mergePreview(deps: MergeDeps, link: LinkRecord): Promise<MergePreview> {
  const cfg = deps.config()
  const { repo, source } = target(link, cfg)
  await scrub(repo)
  const patterns = [...cfg.sensitive_patterns, ...link.exclude_paths]
  const removed = link.removed_paths
  const hidden = (p: string): boolean => matchesSensitive(p, patterns) || removed.some((r) => p === r || p.startsWith(r + '/'))
  const raw = await runGit(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const changes = parseStatus(raw).filter((c) => !hidden(c.path)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const docExt = new Set(cfg.doc_extensions.map((e) => e.toLowerCase()))
  const files = changes.map((c) => {
    const base = c.path.slice(c.path.lastIndexOf('/') + 1)
    const dot = base.lastIndexOf('.')
    return { path: c.path, status: c.status, is_doc: dot > 0 && docExt.has(base.slice(dot + 1).toLowerCase()) }
  })
  const lines: string[] = []
  for (const c of changes) lines.push(c.path + ':' + (await contentHash(repo, c)))
  const base = link.workspace?.base_commit
  const ahead = base ? Number((await runGit(repo, ['rev-list', '--count', base + '..HEAD']).catch(() => '0')).trim()) : 0
  return {
    files,
    commits_hint: ahead + (files.length > 0 ? 1 : 0),
    target_branch: await freeBranchName(source, link.id),
    digest: sha256(lines.join('\n')),
    merge_hint: deps.scenario(link.scenario)?.merge_hint,
  }
}

/**
 * 合回：digest 与当前清单一致才执行，否则抛 MergeConflictError。
 * 在克隆里建 portal/<链接> 分支，只暂存清单里的路径并提交，再 fetch 到源仓库的新分支名（已有同名则加序号，不加 --force）。
 * 源仓库已有分支、HEAD、工作树都不动。无改动抛 NothingToMergeError。返回源仓库里的分支名。
 */
export async function mergeBack(deps: MergeDeps, link: LinkRecord, digest: string): Promise<{ branch: string }> {
  const { repo, source } = target(link, deps.config())
  const p = await mergePreview(deps, link)
  if (p.digest !== digest) throw new MergeConflictError()
  if (p.files.length === 0) throw new NothingToMergeError()
  await scrub(repo)
  const local = 'portal/' + link.id
  const current = (await runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  if (current !== local) await runGit(repo, ['switch', '-q', '-c', local])
  const paths = p.files.map((f) => f.path)
  for (let i = 0; i < paths.length; i += ADD_CHUNK) await runGit(repo, ['add', '-A', '--', ...paths.slice(i, i + ADD_CHUNK)])
  const staged = await runGit(repo, ['diff', '--cached', '--name-only'])
  if (staged.trim() === '') throw new NothingToMergeError()
  const label = link.label.replace(/\s+/g, ' ').trim()
  await runGit(repo, ['-c', 'user.name=portal', '-c', 'user.email=portal@localhost', 'commit', '-q', '--no-verify', '-m', 'portal: ' + label + ' ' + link.id])
  const branch = await freeBranchName(source, link.id)
  await runGit(source, ['fetch', '--no-tags', repo, local + ':refs/heads/' + branch])
  return { branch }
}
