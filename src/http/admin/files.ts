import { execFile } from 'node:child_process'
import { createReadStream } from 'node:fs'
import { lstat, realpath } from 'node:fs/promises'
import { extname, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { json, type Route, type RouteResponse } from '../router.js'
import type { AdminFacade } from '../../types/api.js'
import type { FileRecord } from '../../types/message.js'
import { dataPaths } from '../../store/paths.js'
import { sanitizeFileName } from '../../util/safepath.js'

/** 执行本机命令（参数数组，不经 shell）。测试里换成记录参数的替身。 */
export type Opener = (args: string[]) => Promise<void>

export const systemOpener: Opener = (args) => new Promise((resolve, reject) => {
  execFile(args[0], args.slice(1), (err) => { if (err) reject(err); else resolve() })
})

/** 允许「用本机默认软件打开」的存档副本扩展名（eng-spec §4.9）；只看扩展名，不做内容嗅探。 */
const OPENABLE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf', '.md', '.txt'])

export interface FileDeps { dataDir: string; opener: Opener }

type Located = { kind: 'ok'; rec: FileRecord; path: string; size: number } | { kind: 'gone' } | { kind: 'none' }

/**
 * 只认文件编号：按记录取存档副本——带 path 的在链接的 transfer 目录，否则 files/<file_id>-<清洗名>；真实路径必须仍在对应的目录内。
 * 已删除的文件、不存在的编号、被替换成目录或符号链接逃逸的副本分别得到 gone / none。
 */
async function locate(f: AdminFacade, deps: FileDeps, linkId: string, fileId: string): Promise<Located> {
  const detail = await f.linkDetail(linkId)
  const rec = detail.files.find((x) => x.id === fileId)
  if (!rec) return { kind: 'none' }
  if (rec.deleted_at) return { kind: 'gone' }
  const dir = rec.path ? detail.link.workspace?.transfer?.dir : dataPaths(deps.dataDir).filesDir(linkId)
  if (!dir) return { kind: 'none' }
  const path = rec.path ?? join(dir, rec.id + '-' + sanitizeFileName(rec.name))
  let size: number
  try {
    const st = await lstat(path)
    size = st.size
    if (!st.isFile()) return { kind: 'none' }
    const real = await realpath(path); const root = await realpath(dir)
    if (!real.startsWith(root + sep)) return { kind: 'none' }
  } catch { return { kind: 'none' } }
  return { kind: 'ok', rec, path, size }
}

const missing = (l: Located): RouteResponse | null =>
  l.kind === 'gone' ? json(410, { error: 'gone' }) : l.kind === 'none' ? json(404, { error: 'not_found' }) : null

const disposition = (name: string): string => "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

export function buildFileRoutes(f: AdminFacade, deps: FileDeps): Route[] {
  const base = '/admin/api/links/:id'
  const act = (reveal: boolean): Route['handler'] => async (req) => {
    const l = await locate(f, deps, req.params.id, req.params.fid)
    if (l.kind !== 'ok') return missing(l) as RouteResponse
    if (!reveal && !OPENABLE.has(extname(l.path).toLowerCase())) return json(403, { error: 'not_openable', message: '这类文件只能下载或在访达中显示' })
    await deps.opener(reveal ? ['open', '-R', l.path] : ['open', l.path])
    return json(200, { ok: true })
  }
  return [
    {
      method: 'GET', pattern: base + '/files.zip',
      handler: async (req) => {
        const detail = await f.linkDetail(req.params.id)
        const items: { name: string; path: string }[] = []; const used = new Set<string>()
        for (const rec of detail.files) {
          const l = await locate(f, deps, req.params.id, rec.id)
          if (l.kind !== 'ok') continue
          let name = rec.name; let n = 2
          while (used.has(name)) { const e = extname(rec.name); name = rec.name.slice(0, rec.name.length - e.length) + ' (' + n++ + ')' + e }
          used.add(name); items.push({ name, path: l.path })
        }
        return { status: 200, headers: { 'content-type': 'application/zip', 'content-disposition': disposition('往来文件-' + req.params.id + '.zip'), 'x-content-type-options': 'nosniff' }, body: Readable.from(zipStream(items)) }
      },
    },
    {
      method: 'GET', pattern: base + '/files/:fid',
      handler: async (req) => {
        const l = await locate(f, deps, req.params.id, req.params.fid)
        if (l.kind !== 'ok') return missing(l) as RouteResponse
        return { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-disposition': disposition(l.rec.name), 'content-length': String(l.size), 'x-content-type-options': 'nosniff' }, body: createReadStream(l.path) }
      },
    },
    { method: 'POST', pattern: base + '/files/:fid/open', handler: act(false) },
    { method: 'POST', pattern: base + '/files/:fid/reveal', handler: act(true) },
    { method: 'DELETE', pattern: base + '/files/:fid', handler: async (req) => { await f.deleteFile(req.params.id, req.params.fid); return json(200, { ok: true }) } },
    { method: 'DELETE', pattern: base + '/files', handler: async (req) => { await f.deleteAllFiles(req.params.id); return json(200, { ok: true }) } },
  ]
}

/**
 * 流式生成 zip：只存储不压缩，每个条目用数据描述符（标志位 3）在数据之后补 CRC 与大小，
 * 名字按 UTF-8（标志位 11）；不支持 zip64，单文件与总量受往来文件上限约束，远小于 4 GiB。
 */
async function* zipStream(items: { name: string; path: string }[]): AsyncGenerator<Buffer> {
  const central: Buffer[] = []; let offset = 0
  const emit = (b: Buffer): Buffer => { offset += b.length; return b }
  for (const it of items) {
    const name = Buffer.from(it.name, 'utf8'); const start = offset
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0808, 6); lh.writeUInt16LE(0, 8)
    lh.writeUInt16LE(0x21, 12); lh.writeUInt16LE(name.length, 26)
    yield emit(lh); yield emit(name)
    let crc = 0; let size = 0
    for await (const chunk of createReadStream(it.path)) { const b = chunk as Buffer; crc = crc32(b, crc); size += b.length; yield emit(b) }
    const dd = Buffer.alloc(16)
    dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(size, 8); dd.writeUInt32LE(size, 12)
    yield emit(dd)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0808, 8)
    ch.writeUInt16LE(0x21, 14); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(size, 20); ch.writeUInt32LE(size, 24)
    ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(start, 42)
    central.push(ch, name)
  }
  const cdStart = offset; const cd = Buffer.concat(central)
  yield emit(cd)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(items.length, 8); end.writeUInt16LE(items.length, 10)
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(cdStart, 16)
  yield end
}
