import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, readlink, rm, rmdir, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { MergePreview } from '../types/api.js'
import type { PortalConfig } from '../types/config.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { HttpError, ValidationError } from '../util/errors.js'
import { runGit } from './gitclone.js'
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

const MERGEABLE: LinkRecord['status'][] = ['active', 'expired', 'revoked']
const COPY_CHUNK = 1024 * 1024

const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex')

function target(link: LinkRecord, cfg: PortalConfig): { repo: string; source: string; baseCommit: string } {
  const repo = link.workspace?.repo
  if (!repo || !MERGEABLE.includes(link.status)) throw new Error('cannot merge: link has no usable clone (status ' + link.status + ')')
  const project = link.workspace?.project
  if (project === undefined || !Object.hasOwn(cfg.projects, project)) throw new Error('cannot merge: source project is not configured')
  const baseCommit = link.workspace?.base_commit
  if (!baseCommit) throw new Error('cannot merge: link has no base commit')
  return { repo, source: cfg.projects[project].path, baseCommit }
}

/** 路径上任一段是 .git（大小写不敏感、去尾部空格与点）：不进快照。 */
const isGitSegment = (name: string): boolean => name.replace(/[ .]+$/, '').toLowerCase() === '.git'

/**
 * 把代理工作区里的普通文件与符号链接（链接只复制「目标文字」，从不跟随）复制进 dest，返回跳过的路径。
 * 不碰 repo/.git 与任何层级的 .git 目录；特殊文件（管道、套接字、设备）、读取时已不是普通文件的条目、
 * 与 hidden 路径冲突的条目都跳过。读文件用 O_NOFOLLOW 打开并核对 dev/ino 与 lstat 一致，
 * 代理在遍历期间把目录或文件换成指向宿主文件的链接也读不出宿主内容。
 */
async function copyWorkspaceFiles(repo: string, dest: string, hidden: (rel: string) => boolean): Promise<string[]> {
  const skipped: string[] = []
  const walk = async (rel: string): Promise<void> => {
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
        await mkdir(dirname(join(dest, relPath)), { recursive: true })
        if (st.isSymbolicLink()) {
          const to = await readlink(full)
          if (to.includes('\0')) throw new Error('bad link')
          await symlink(to, join(dest, relPath))
        } else if (st.isFile()) {
          await copyRegular(full, join(dest, relPath), st.dev, st.ino, st.mode & 0o111 ? 0o755 : 0o644)
        } else skipped.push(relPath)
      } catch { skipped.push(relPath) }
    }
  }
  await walk('')
  return skipped.sort()
}

async function copyRegular(from: string, to: string, dev: number, ino: number, mode: number): Promise<void> {
  const src = await open(from, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const st = await src.stat()
    if (!st.isFile() || st.dev !== dev || st.ino !== ino) throw new Error('changed during copy')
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

interface Change { path: string; status: 'added' | 'modified' | 'deleted'; mode: string; blob: string }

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
}

/**
 * 在门户自己的数据目录里建一个干净的临时仓库：检出源仓库的基线提交，再把代理工作区的普通文件复制进来并暂存。
 * 全程不在代理可写的克隆里运行 git，也不读写它的 .git。隐藏路径（敏感模式、被清除路径、追加排除目录）
 * 不复制，临时仓库里保持基线内容，因此既不进清单也不产生删除记录。
 * 清单与 digest 取自这个仓库的暂存区，之后提交的就是它，不会与确认层展示的清单分叉。
 */
async function buildCandidate(deps: MergeDeps, link: LinkRecord): Promise<Candidate> {
  const cfg = deps.config()
  const { repo, source, baseCommit } = target(link, cfg)
  const patterns = [...cfg.sensitive_patterns, ...link.exclude_paths]
  const removed = link.removed_paths
  const hidden = (p: string): boolean => matchesSensitive(p, patterns) || removed.some((r) => p === r || p.startsWith(r + '/'))
  const parent = join(deps.dataDir, 'merge-tmp')
  await mkdir(parent, { recursive: true })
  const dir = join(parent, link.id + '-' + randomBytes(4).toString('hex'))
  await mkdir(dir)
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
    const skipped = await copyWorkspaceFiles(repo, dir, hidden)
    await runGit(dir, ['add', '-A'])
    const raw = await runGit(dir, ['diff', '--cached', '--raw', '-z', '--no-renames', '--no-abbrev', baseCommit])
    const changes = parseRaw(raw)
    const digest = sha256(changes.map((c) => c.status + ':' + c.mode + ':' + c.blob + ':' + c.path).join('\n'))
    return { dir, changes, skipped, digest, source }
  } catch (e) {
    await rm(dir, { recursive: true, force: true })
    throw e
  }
}

function previewOf(deps: MergeDeps, link: LinkRecord, c: Candidate, branch: string): MergePreview {
  const docExt = new Set(deps.config().doc_extensions.map((e) => e.toLowerCase()))
  const files = c.changes.map((ch) => {
    const base = ch.path.slice(ch.path.lastIndexOf('/') + 1)
    const dot = base.lastIndexOf('.')
    return { path: ch.path, status: ch.status, is_doc: dot > 0 && docExt.has(base.slice(dot + 1).toLowerCase()) }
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
