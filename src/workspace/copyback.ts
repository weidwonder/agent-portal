import { createHash, randomBytes } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, rename, rm } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import type { MergePreview } from '../types/api.js'
import type { LinkRecord } from '../types/link.js'
import { dataPaths } from '../store/paths.js'
import { atomicWriteJson } from '../util/atomic.js'
import { compileDeliverables, matchesCompiled } from './deliverables.js'
import { resolveSource } from './dirs.js'
import { assertMergeable, copyWorkspaceFiles, MergeConflictError, NothingToMergeError, type MergeDeps } from './mergeback.js'
import { matchesSensitive } from './sensitive.js'

/** 复制来源（源是普通目录）的合回：列出相对复制时的新增与修改，按场景交付物范围复制回原目录。 */

const MiB = 1024 * 1024
const MERGE_TMP = 'merge-tmp'
const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')

interface Item { path: string; status: 'added' | 'modified'; hash: string; linkTo?: string; inScope: boolean; conflict: boolean }
interface Candidate { stage: string; items: Item[]; source: string; digest: string; baseline: Record<string, string> }

const baselineFile = (deps: MergeDeps, link: LinkRecord): string => dataPaths(deps.dataDir).linkFile(link.id, 'copy-base.json')

/** 目标路径的上级目录链上没有符号链接或普通文件占位（不存在的部分稍后创建）。 */
async function parentsClean(root: string, rel: string): Promise<boolean> {
  let cur = root
  for (const seg of dirname(rel) === '.' ? [] : dirname(rel).split('/')) {
    cur = join(cur, seg)
    const st = await lstat(cur).catch(() => null)
    if (!st) return true
    if (!st.isDirectory()) return false
  }
  return true
}

async function stageFiles(stage: string): Promise<{ path: string; hash: string; linkTo?: string }[]> {
  const out: { path: string; hash: string; linkTo?: string }[] = []
  const walk = async (rel: string): Promise<void> => {
    for (const ent of await readdir(rel === '' ? stage : join(stage, rel), { withFileTypes: true })) {
      const p = rel === '' ? ent.name : rel + '/' + ent.name
      const st = await lstat(join(stage, p))
      if (st.isDirectory()) await walk(p)
      else if (st.isSymbolicLink()) out.push({ path: p, hash: '', linkTo: (await readlink(join(stage, p))).slice(0, 300) })
      else if (st.isFile()) out.push({ path: p, hash: sha256(await readFile(join(stage, p))) })
    }
  }
  await walk('')
  return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

async function build(deps: MergeDeps, link: LinkRecord): Promise<Candidate> {
  const cfg = deps.config()
  const repo = assertMergeable(link)
  const m = deps.scenario(link.scenario)
  const src = m ? resolveSource(cfg, m, link.params) : undefined
  if (!m || !src || !src.ok) throw new Error('cannot merge: source directory is not available')
  if (link.workspace?.source !== undefined && link.workspace.source !== src.path) throw new Error('cannot merge: source directory is no longer the one the workspace was made from')
  const baseline = (JSON.parse(await readFile(baselineFile(deps, link), 'utf8')) as { files: Record<string, string> }).files
  const patterns = [...cfg.sensitive_patterns, ...link.exclude_paths]
  const hidden = (p: string): boolean => matchesSensitive(p, patterns) || p.split('/').includes('node_modules')
  const parent = join(deps.dataDir, MERGE_TMP)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  await chmod(parent, 0o700)
  const stage = join(parent, link.id + '-' + randomBytes(4).toString('hex'))
  await mkdir(stage, { mode: 0o700 })
  try {
    await copyWorkspaceFiles(repo, stage, hidden, cfg.link_limits.disk_mb * MiB)
    const compiled = compileDeliverables(m.deliverables ?? [])
    const items: Item[] = []
    for (const f of await stageFiles(stage)) {
      const base = baseline[f.path]
      if (f.linkTo === undefined && base === f.hash) continue
      const inScope = f.linkTo === undefined && (m.deliverables ?? []).length > 0 && matchesCompiled(f.path, compiled)
      let conflict = false
      if (inScope) {
        const target = join(src.path, f.path)
        const st = await lstat(target).catch(() => null)
        conflict = !(await parentsClean(src.path, f.path))
          || (base === undefined ? st !== null : !st || !st.isFile() || sha256(await readFile(target)) !== base)
      }
      items.push({ path: f.path, status: base === undefined ? 'added' : 'modified', hash: f.hash, ...(f.linkTo !== undefined ? { linkTo: f.linkTo } : {}), inScope, conflict })
    }
    const digest = sha256(items.map((i) => [i.status, i.path, i.hash, i.linkTo ?? '', i.inScope, i.conflict].join(':')).join('\n'))
    return { stage, items, source: src.path, digest, baseline }
  } catch (e) {
    await rm(stage, { recursive: true, force: true })
    throw e
  }
}

export async function copyPreview(deps: MergeDeps, link: LinkRecord): Promise<MergePreview> {
  const c = await build(deps, link)
  try {
    const docExt = new Set(deps.config().doc_extensions.map((e) => e.toLowerCase()))
    const files = c.items.map((i) => {
      const base = i.path.slice(i.path.lastIndexOf('/') + 1)
      const dot = base.lastIndexOf('.')
      const flags = { ...(i.inScope ? {} : { out_of_scope: true as const }), ...(i.conflict ? { source_changed: true as const } : {}) }
      if (i.linkTo !== undefined) return { path: i.path, status: i.status, is_doc: false, link_to: i.linkTo, ...flags }
      return { path: i.path, status: i.status, is_doc: dot > 0 && docExt.has(base.slice(dot + 1).toLowerCase()), ...flags }
    })
    return { files, commits_hint: 0, target_branch: '', digest: c.digest, merge_hint: deps.scenario(link.scenario)?.merge_hint, mode: 'copy', target_dir: c.source }
  } finally { await rm(c.stage, { recursive: true, force: true }) }
}

/** digest 与当前清单一致才执行；只复制范围内且原目录未变的文件，其余不动。返回复制的文件数。 */
export async function copyBack(deps: MergeDeps, link: LinkRecord, digest: string): Promise<{ branch: string; copied: number }> {
  const c = await build(deps, link)
  try {
    if (c.digest !== digest) throw new MergeConflictError()
    const todo = c.items.filter((i) => i.inScope && !i.conflict)
    if (todo.length === 0) throw new NothingToMergeError()
    let copied = 0
    try {
      for (const i of todo) {
        const target = join(c.source, i.path)
        if (!(await parentsClean(c.source, i.path))) throw new Error('target path changed: ' + i.path)
        await mkdir(dirname(target), { recursive: true })
        if (!(await parentsClean(c.source, i.path))) throw new Error('target path changed: ' + i.path)
        if (i.status === 'added') await copyFile(join(c.stage, i.path), target, constants.COPYFILE_EXCL)
        else {
          // 写前再核对一次：原目录的文件仍是复制时的内容才覆盖，并保留原文件的权限位。
          const st = await lstat(target).catch(() => null)
          if (!st || !st.isFile() || sha256(await readFile(target)) !== c.baseline[i.path]) continue
          const tmp = join(dirname(target), '.portal-' + randomBytes(4).toString('hex') + '.tmp')
          try {
            await copyFile(join(c.stage, i.path), tmp, constants.COPYFILE_EXCL)
            await chmod(tmp, st.mode & 0o7777)
            await rename(tmp, target)
          } catch (e) { await rm(tmp, { force: true }); throw e }
        }
        c.baseline[i.path] = i.hash
        copied++
      }
    } finally {
      // 中途失败也把已复制的记进基线，下次预览不会把它们当成「原目录已变化」。
      if (copied > 0) await atomicWriteJson(baselineFile(deps, link), { files: c.baseline }, 0o600)
    }
    if (copied === 0) throw new NothingToMergeError()
    return { branch: '', copied }
  } finally { await rm(c.stage, { recursive: true, force: true }) }
}
