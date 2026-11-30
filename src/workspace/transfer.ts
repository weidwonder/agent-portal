import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { PortalConfig } from '../types/config.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { sanitizeFileName } from '../util/safepath.js'
import { isRepoTop, within } from './dirs.js'

/** 往来文件目录的不可用原因码；对方侧只看到码，详情进管理员告警。 */
export type TransferErrorCode = 'transfer_dir_invalid' | 'transfer_dir_forbidden' | 'transfer_dir_unwritable'

export class TransferError extends Error {
  readonly code: TransferErrorCode
  constructor(code: TransferErrorCode, detail: string) {
    super(code + ': ' + detail)
    this.name = 'TransferError'
    this.code = code
  }
}

/** 链接的往来文件目录（LinkRecord.workspace.transfer）：root 是 transfer_dir 的 realpath，dir 是本链接的归档目录。 */
export type TransferInfo = NonNullable<NonNullable<LinkRecord['workspace']>['transfer']>

/** transfer_dir 模板里的参数引用 {param:<键>}。 */
export const TRANSFER_PARAM_REF = /\{param:([A-Za-z0-9_-]+)\}/g
const LABEL_MAX = 40

const expandHome = (p: string): string => (p === '~' ? homedir() : p.startsWith('~/') ? join(homedir(), p.slice(2)) : p)

export type TransferRoot = { ok: true; path: string } | { ok: false; reason: string }

/** 参数值换成宿主路径：project 参数存的是配置 projects 的键，取它登记的目录；dir 参数本身就是绝对路径。 */
function pathOfParam(cfg: PortalConfig, params: Record<string, string>, key: string): string | undefined {
  const v = params[key]
  if (v === undefined || v === '') return undefined
  // 旧链接的 dir 参数存的也可能是配置 projects 的键（同 resolveSource）
  if (!isAbsolute(v) && Object.hasOwn(cfg.projects, v)) return cfg.projects[v].path
  return v
}

/**
 * 往来文件的存放目录（未经文件系统校验）。优先级：场景 transfer_dir（模板，可含 {param:键}、~）；
 * 否则按声明顺序第一个有值的 dir 或 project 参数所选目录；都没有返回 null（往来文件留在门户数据目录）。
 */
export function transferRootOf(cfg: PortalConfig, m: ScenarioManifest, params: Record<string, string>): TransferRoot | null {
  if (m.transfer_dir !== undefined) {
    let missing: string | null = null
    const text = expandHome(m.transfer_dir.replace(TRANSFER_PARAM_REF, (_w, key: string) => {
      const v = pathOfParam(cfg, params, key)
      if (v === undefined) { missing ??= key; return '' }
      return v
    }))
    if (missing !== null) return { ok: false, reason: 'transfer_dir refers to a param without a value: ' + missing }
    if (!isAbsolute(text)) return { ok: false, reason: 'transfer_dir is not an absolute path' }
    return { ok: true, path: text }
  }
  for (const p of m.params) {
    if (p.type !== 'dir' && p.type !== 'project') continue
    const v = pathOfParam(cfg, params, p.key)
    if (v !== undefined) return isAbsolute(v) ? { ok: true, path: v } : { ok: false, reason: 'param ' + p.key + ' is not a directory path' }
  }
  return null
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** <YYYYMMDD>-<备注名>-<链接id>：日期取链接创建日（本地时区），备注名是清洗过的「给谁」。 */
export function transferFolderName(link: Pick<LinkRecord, 'id' | 'label' | 'created_at'>): string {
  const d = new Date(link.created_at)
  const day = String(d.getFullYear()) + pad(d.getMonth() + 1) + pad(d.getDate())
  const label = link.label.trim() === '' ? '' : Array.from(sanitizeFileName(link.label).replace(/^[.\s]+|\s+$/g, '').replace(/\s+/g, '_')).slice(0, LABEL_MAX).join('')
  return day + '-' + (label || 'link') + '-' + link.id
}

/**
 * 建好 <root>/.tmp/transfer/<链接目录>/{收到,发出}（transfer 及其下目录权限 0700）并核对真实性：
 * 每一级的 realpath 必须等于它的字面路径，即沿途没有符号链接把写入引到 root 之外。失败抛 TransferError。
 */
export async function ensureTransferDirs(t: Pick<TransferInfo, 'root' | 'dir' | 'in' | 'out'>): Promise<void> {
  try {
    const rootReal = await realpath(t.root)
    if (rootReal !== t.root || !(await stat(rootReal)).isDirectory()) throw new TransferError('transfer_dir_invalid', 'transfer root is not a real directory: ' + t.root)
    const base = join(t.root, '.tmp', 'transfer')
    // 逐级先核对再创建：已存在的一级必须是真实目录（不是符号链接），符号链接的目标里不会被建出任何东西。
    for (const d of [join(t.root, '.tmp'), base, t.dir, t.in, t.out]) {
      const st = await lstat(d).catch(() => null)
      // 并行准备同一项目的两个链接会同时建 .tmp、.tmp/transfer：EEXIST 当已存在，下面的 realpath 核对照旧防符号链接
      if (st === null) await mkdir(d, { mode: d === join(t.root, '.tmp') ? 0o755 : 0o700 }).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e })
      else if (!st.isDirectory()) throw new TransferError('transfer_dir_forbidden', 'transfer path is not a real directory: ' + d)
      if ((await realpath(d)) !== d) throw new TransferError('transfer_dir_forbidden', 'transfer path escapes the transfer root: ' + d)
    }
    await chmod(base, 0o700)
  } catch (e) {
    if (e instanceof TransferError) throw e
    throw new TransferError('transfer_dir_unwritable', e instanceof Error ? e.message : String(e))
  }
}

/** 目录 root 是 git 仓库顶层、且 .gitignore 没有忽略 .tmp/transfer 时为 true（建链接完成页据此提示）。 */
async function gitUnignored(root: string): Promise<boolean> {
  if (!isRepoTop(root)) return false
  return new Promise((resolve) => {
    execFile('git', ['-C', root, 'check-ignore', '-q', '.tmp/transfer/x'], { timeout: 10_000 }, (err) => {
      resolve(err !== null && (err as { code?: unknown }).code === 1)
    })
  })
}

/**
 * 解析并建好链接的往来文件目录。transfer_dir 解析后的 realpath 须存在、是目录，且不在 forbidden（门户 data 与 scenarios 目录）之内。
 * 同一链接重复调用幂等，已有的文件不动。
 */
export async function prepareTransfer(link: LinkRecord, rootPath: string, forbidden: string[]): Promise<TransferInfo> {
  let root: string
  try { root = await realpath(rootPath) } catch { throw new TransferError('transfer_dir_invalid', 'transfer_dir does not exist: ' + rootPath) }
  if (!(await stat(root).then((s) => s.isDirectory(), () => false))) throw new TransferError('transfer_dir_invalid', 'transfer_dir is not a directory: ' + rootPath)
  for (const f of forbidden) {
    const real = await realpath(f).catch(() => f)
    if (within(real, root)) throw new TransferError('transfer_dir_forbidden', 'transfer_dir is inside the portal data or scenarios directory: ' + root)
  }
  const dir = join(root, '.tmp', 'transfer', transferFolderName(link))
  const t: TransferInfo = { root, dir, in: join(dir, '收到'), out: join(dir, '发出') }
  await ensureTransferDirs(t)
  return (await gitUnignored(root)) ? { ...t, git_unignored: true } : t
}
