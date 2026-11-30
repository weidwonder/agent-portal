import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readlink, realpath, rm, rmdir, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { MergePreview } from '../types/api.js'
import type { PortalConfig } from '../types/config.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { HttpError, ValidationError } from '../util/errors.js'
import { compileDeliverables, matchesCompiled } from './deliverables.js'
import { runGit } from './gitclone.js'
import { resolveSource } from './dirs.js'
import { matchesSensitive } from './sensitive.js'

export interface MergeDeps {
  dataDir: string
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

/** 只有已结束的链接可合回：会话已停，代理不会再改工作区。 */
const MERGEABLE: LinkRecord['status'][] = ['expired', 'revoked']
const MiB = 1024 * 1024
const COPY_CHUNK = 1024 * 1024
const MERGE_TMP = 'merge-tmp'

/** 启动时清掉上次进程崩溃留下的合回临时目录（目录里有源仓库基线的完整检出）。 */
export async function sweepMergeTmp(dataDir: string): Promise<void> {
  await rm(join(dataDir, MERGE_TMP), { recursive: true, force: true })
}

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex')

/** 链接处于可合回的状态，返回工作区里的仓库目录；否则抛错。git 与复制两种来源共用。 */
export function assertMergeable(link: LinkRecord): string {
  const repo = link.workspace?.repo
  if (link.status === 'active') throw new ValidationError(['请先收回链接，等会话停止后再合回'])
  if (!repo || !MERGEABLE.includes(link.status)) throw new Error('cannot merge: link has no usable clone (status ' + link.status + ')')
  if (link.stop_pending) throw new ValidationError(['会话还没有停下，请稍后再合回'])
  return repo
}

function target(link: LinkRecord, cfg: PortalConfig, m: ScenarioManifest | undefined): { repo: string; source: string; baseCommit: string } {
  const repo = assertMergeable(link)
  const src = m ? resolveSource(cfg, m, link.params) : undefined
  if (src === undefined || !src.ok || !src.git) throw new Error('cannot merge: source project is not configured')
  if (link.workspace?.source !== undefined && link.workspace.source !== src.path) throw new Error('cannot merge: source directory is no longer the one the workspace was made from')
  const baseCommit = link.workspace?.base_commit
  if (!baseCommit) throw new Error('cannot merge: link has no base commit')
  return { repo, source: src.path, baseCommit }
}

/** 路径上任一段是 .git（大小写不敏感、去尾部空格与点）：不进快照。 */
export const isGitSegment = (name: string): boolean => name.replace(/[ .]+$/, '').toLowerCase() === '.git'

/** 工作区文件总量超过上限（对应 HTTP 422，文字直接展示）。 */
class MergeTooLargeError extends ValidationError {
  constructor(mb: number) { super(['工作区文件总量超过 ' + mb + ' MB，无法合回；请先删掉不需要的大文件']) }
}

/** 测试用的插入点：在遍历的两个检查点之后、真正读取之前执行，用来模拟代理在两步之间换目录。 */
export interface CopyHooks {
  afterLstat?(rel: string): Promise<void>
  beforeReaddir?(rel: string): Promise<void>
}

/**
 * 把代理工作区里的普通文件与符号链接（链接只复制「目标文字」，从不跟随）复制进 dest，返回跳过的路径。
 * 不碰 repo/.git 与任何层级的 .git 目录；特殊文件（管道、套接字、设备）、读取时已不是普通文件的条目、
 * 与 hidden 路径冲突的条目都跳过；总字节数超过 maxBytes 抛 MergeTooLargeError。
 * 合回只在会话已停时执行（见 target），下面是第二层防线：代理的进程若仍在运行，也读不出工作区之外的内容——
 * 每个目录读取前与每个文件打开前后，都核对其真实路径仍等于「工作区真实根 + 相对路径」；
 * 文件用 O_NOFOLLOW 打开并核对 dev/ino 与 lstat 一致。任一不符就跳过该条目。
 */
export async function copyWorkspaceFiles(
  repo: string, dest: string, hidden: (rel: string) => boolean, maxBytes = Infinity, hooks: CopyHooks = {},
): Promise<string[]> {
  const skipped: string[] = []
  const realRepo = await realpath(repo)
  let total = 0
  const dirOk = async (rel: string): Promise<boolean> => {
    const real = await realpath(rel === '' ? repo : join(repo, rel)).catch(() => null)
    return real === (rel === '' ? realRepo : join(realRepo, rel))
  }
  const walk = async (rel: string): Promise<void> => {
    await hooks.beforeReaddir?.(rel)
    if (!(await dirOk(rel))) { if (rel !== '') skipped.push(rel + '/'); return }
    const entries = await readdir(rel === '' ? repo : join(repo, rel), { withFileTypes: true })
    for (const ent of entries) {
      if (isGitSegment(ent.name)) continue
      const relPath = rel === '' ? ent.name : rel + '/' + ent.name
      const full = join(repo, relPath)
      const st = await lstat(full).catch(() => null)
      if (!st) continue
      if (st.isDirectory()) { await walk(relPath); continue }
      if (hidden(relPath)) continue
      try {
        await hooks.afterLstat?.(relPath)
        if (!(await dirOk(rel))) throw new Error('directory moved')
        await mkdir(dirname(join(dest, relPath)), { recursive: true })
        if (st.isSymbolicLink()) {
          const to = await readlink(full)
          if (to.includes('\0')) throw new Error('bad link')
          await symlink(to, join(dest, relPath))
        } else if (st.isFile()) {
          total += st.size
          if (total > maxBytes) throw new MergeTooLargeError(Math.floor(maxBytes / MiB))
          await copyRegular(full, join(dest, relPath), st.dev, st.ino, st.mode & 0o111 ? 0o755 : 0o644, () => dirOk(rel))
        } else skipped.push(relPath)
      } catch (err) {
        if (err instanceof MergeTooLargeError) throw err
        skipped.push(relPath)
      }
    }
  }
  await walk('')
  return skipped.sort()
}

async function copyRegular(from: string, to: string, dev: number, ino: number, mode: number, parentStillInside: () => Promise<boolean>): Promise<void> {
  const src = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await src.stat()
    if (!st.isFile() || st.dev !== dev || st.ino !== ino) throw new Error('changed during copy')
    if (!(await parentStillInside())) throw new Error('directory moved')
    const out = await open(to, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode)
    try {
      const buf = Buffer.allocUnsafe(COPY_CHUNK)
      for (;;) {
        const { bytesRead } = await src.read(buf, 0, COPY_CHUNK, null)
        if (bytesRead === 0) break
        await out.write(buf, 0, bytesRead)
      }
    } finally { await out.close() }
  } finally { await src.close() }
}

interface Change { path: string; status: 'added' | 'modified' | 'deleted'; mode: string; blob: string; linkTo?: string }

/** 解析 diff --cached --raw -z（无重命名）：每条是「:旧模式 新模式 旧id 新id 状态」与路径两段。 */
function parseRaw(out: string): Change[] {
  const parts = out.split('\0')
  const changes: Change[] = []
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i]!.split(' ')
    const path = parts[i + 1]!
    const letter = (meta[4] ?? '')[0]
    const status = letter === 'A' ? 'added' : letter === 'D' ? 'deleted' : 'modified'
    changes.push({ path, status, mode: meta[1] ?? '', blob: meta[3] ?? '' })
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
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

interface Candidate {
  dir: string
  changes: Change[]
  skipped: string[]
  digest: string
  source: string
  /** 被源仓库 .gitignore 忽略、按场景交付物声明带入快照的路径。 */
  ignoredByDeliverable: Set<string>
}

/**
 * 在门户自己的数据目录里建一个干净的临时仓库：检出源仓库的基线提交，再把代理工作区的普通文件复制进来并暂存。
 * 全程不在代理可写的克隆里运行 git，也不读写它的 .git。隐藏路径（敏感模式、被清除路径、追加排除目录）
 * 不复制，临时仓库里保持基线内容，因此既不进清单也不产生删除记录。
 * 清单与 digest 取自这个仓库的暂存区，之后提交的就是它，不会与确认层展示的清单分叉。
 */
async function buildCandidate(deps: MergeDeps, link: LinkRecord): Promise<Candidate> {
  const cfg = deps.config()
  const { repo, source, baseCommit } = target(link, cfg, deps.scenario(link.scenario))
  const patterns = [...cfg.sensitive_patterns, ...link.exclude_paths]
  const removed = link.removed_paths
  const hidden = (p: string): boolean => matchesSensitive(p, patterns) || removed.some((r) => p === r || p.startsWith(r + '/'))
  const parent = join(deps.dataDir, MERGE_TMP)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  await chmod(parent, 0o700)
  const dir = join(parent, link.id + '-' + randomBytes(4).toString('hex'))
  await mkdir(dir, { mode: 0o700 })
  try {
    await runGit(dir, ['init', '-q', '--template=', '-b', 'main'])
    await runGit(dir, ['fetch', '-q', '--no-tags', '--', source, baseCommit])
    await runGit(dir, ['checkout', '-q', '--detach', baseCommit])
    const tracked = (await runGit(dir, ['ls-files', '-z'])).split('\0').filter(Boolean)
    for (const p of tracked) {
      if (hidden(p)) continue
      await rm(join(dir, p), { force: true })
      // 清空后的父目录也删掉，代理把目录换成文件或链接时才放得进去（rmdir 遇非空目录即停）。
      for (let d = dirname(p); d !== '.'; d = dirname(d)) { try { await rmdir(join(dir, d)) } catch { break } }
    }
    const skipped = await copyWorkspaceFiles(repo, dir, hidden, cfg.link_limits.disk_mb * MiB)
    await runGit(dir, ['add', '-A'])
    const ignoredByDeliverable = await addDeliverables(dir, deps.scenario(link.scenario)?.deliverables ?? [], hidden)
    const raw = await runGit(dir, ['diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', baseCommit])
    const changes = parseRaw(raw)
    for (const c of changes) {
      if (c.mode === '120000' && c.status !== 'deleted') c.linkTo = (await runGit(dir, ['cat-file', 'blob', c.blob])).slice(0, 300)
    }
    const digest = sha256(changes.map((c) => c.status + ':' + c.mode + ':' + c.blob + ':' + c.path).join('\n'))
    return { dir, changes, skipped, digest, source, ignoredByDeliverable }
  } catch (e) {
    await rm(dir, { recursive: true, force: true })
    throw e
  }
}

/**
 * 把命中交付物声明、却被临时仓库的 .gitignore 挡在 add -A 之外的文件强制暂存，返回这些路径。
 * 复制阶段已经跳过隐藏路径，这里再核一次，隐藏规则的优先级因此不依赖复制阶段的实现。
 */
async function addDeliverables(dir: string, patterns: string[], hidden: (rel: string) => boolean): Promise<Set<string>> {
  if (patterns.length === 0) return new Set()
  const ignored = (await runGit(dir, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'])).split('\0').filter(Boolean)
  const compiled = compileDeliverables(patterns)
  const picked = ignored.filter((p) => matchesCompiled(p, compiled) && !hidden(p))
  for (let i = 0; i < picked.length; i += 200) await runGit(dir, ['add', '-f', '--', ...picked.slice(i, i + 200)])
  return new Set(picked)
}

function previewOf(deps: MergeDeps, link: LinkRecord, c: Candidate, branch: string): MergePreview {
  const docExt = new Set(deps.config().doc_extensions.map((e) => e.toLowerCase()))
  const files = c.changes.map((ch) => {
    const base = ch.path.slice(ch.path.lastIndexOf('/') + 1)
    const dot = base.lastIndexOf('.')
    // 符号链接按「非文档」标出并带上目标文字：合并后跟随它会读到链接指向的文件。
    const ignored = c.ignoredByDeliverable.has(ch.path) ? { ignored_by_source: true as const } : {}
    if (ch.linkTo !== undefined) return { path: ch.path, status: ch.status, is_doc: false, link_to: ch.linkTo, ...ignored }
    return { path: ch.path, status: ch.status, is_doc: dot > 0 && docExt.has(base.slice(dot + 1).toLowerCase()), ...ignored }
  })
  return {
    files, commits_hint: files.length > 0 ? 1 : 0, target_branch: branch, digest: c.digest,
    merge_hint: deps.scenario(link.scenario)?.merge_hint,
    ...(c.skipped.length > 0 ? { skipped: c.skipped } : {}),
  }
}

/**
 * 合回预览：相对源仓库基线提交的改动清单，来自 buildCandidate 的临时仓库。digest 覆盖路径、状态、模式与内容 id。
 */
export async function mergePreview(deps: MergeDeps, link: LinkRecord): Promise<MergePreview> {
  const c = await buildCandidate(deps, link)
  try { return previewOf(deps, link, c, await freeBranchName(c.source, link.id)) } finally { await rm(c.dir, { recursive: true, force: true }) }
}

/**
 * 合回：重新建临时仓库，digest 与它的清单一致才提交，否则抛 MergeConflictError。
 * 提交只有一个，父提交是源仓库的基线提交；fetch 到源仓库的新分支名（已有同名则加序号，不加 +）。
 * 源仓库已有分支、HEAD、工作树都不动。无改动抛 NothingToMergeError。返回源仓库里的分支名。
 */
export async function mergeBack(deps: MergeDeps, link: LinkRecord, digest: string): Promise<{ branch: string }> {
  const c = await buildCandidate(deps, link)
  try {
    if (c.digest !== digest) throw new MergeConflictError()
    if (c.changes.length === 0) throw new NothingToMergeError()
    const label = link.label.replace(/\s+/g, ' ').trim()
    await runGit(c.dir, ['-c', 'user.name=portal', '-c', 'user.email=portal@localhost', 'commit', '-q', '--no-verify', '-m', 'portal: ' + label + ' ' + link.id])
    const branch = await freeBranchName(c.source, link.id)
    await runGit(c.source, ['fetch', '-q', '--no-tags', c.dir, 'HEAD:refs/heads/' + branch])
    return { branch }
  } finally { await rm(c.dir, { recursive: true, force: true }) }
}
