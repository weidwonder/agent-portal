import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { chmod, link, mkdir, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { LinkId } from '../types/link.js'
import type { FileRecord } from '../types/message.js'
import type { Clock } from '../util/clock.js'
import { TooLargeError } from '../util/errors.js'
import { JsonlFile } from '../util/jsonl.js'
import { sanitizeFileName } from '../util/safepath.js'
import type { DataPaths } from './paths.js'

export type NewFile = Omit<FileRecord, 'ts'> & { ts?: string }

/**
 * 文件往来：files.jsonl 是索引（追加写，删除文件追加一条带 deleted_at 的记录，读取时按 id 取最新）；
 * files/<file_id>-<清洗名> 是本体，只读 0444，删除时清除。
 */
export function createFilesStore(paths: DataPaths, clock: Clock) {
  const index = (id: LinkId): JsonlFile<FileRecord> => new JsonlFile<FileRecord>(paths.linkFile(id, 'files.jsonl'))
  const bodyPath = (id: LinkId, fileId: string, name: string): string => join(paths.filesDir(id), fileId + '-' + sanitizeFileName(name))
  /**
   * 边写边算 sha256 与字节数到 tmp（0444），超过 maxBytes 抛 TooLargeError；失败清掉 tmp。
   */
  async function meterToFile(tmp: string, body: NodeJS.ReadableStream, maxBytes: number): Promise<{ bytes: number; sha256: string }> {
    const hash = createHash('sha256')
    let bytes = 0
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        bytes += chunk.length
        if (bytes > maxBytes) { cb(new TooLargeError(maxBytes)); return }
        hash.update(chunk)
        cb(null, chunk)
      },
    })
    try {
      await pipeline(body, meter, createWriteStream(tmp, { mode: 0o444 }))
      await chmod(tmp, 0o444)
    } catch (e) {
      await unlink(tmp).catch(() => {})
      throw e
    }
    return { bytes, sha256: hash.digest('hex') }
  }
  /** 第 n 个候选名：n=1 原名，之后在扩展名前追加 -n。 */
  const numbered = (name: string, n: number): string => {
    if (n === 1) return name
    const dot = name.lastIndexOf('.')
    return dot > 0 ? name.slice(0, dot) + '-' + n + name.slice(dot) : name + '-' + n
  }
  const list = async (id: LinkId): Promise<FileRecord[]> => {
    const byId = new Map<string, FileRecord>() // Map 保持首次出现的顺序
    for (const r of await index(id).readAll()) byId.set(r.id, r)
    return [...byId.values()]
  }
  const get = async (id: LinkId, fileId: string): Promise<FileRecord | null> => (await list(id)).find((f) => f.id === fileId) ?? null
  return {
    list,
    get,
    /** 本体路径：记录带 path（在 transfer 目录）用它，否则是门户 data 里的存档副本。 */
    bodyPath: (id: LinkId, rec: Pick<FileRecord, 'id' | 'name' | 'path'>): string => rec.path ?? bodyPath(id, rec.id, rec.name),
    async add(id: LinkId, f: NewFile): Promise<FileRecord> {
      const rec: FileRecord = { ...f, ts: f.ts ?? clock.now().toISOString() }
      await index(id).append(rec)
      return rec
    },
    /**
     * 流式写本体：边写边算 sha256 与字节数，超过 maxBytes 抛 TooLargeError 并清掉临时文件。
     * 先写临时文件，成功后改权限 0444 再 rename 到位，读者看不到半个文件。
     */
    async writeBodyStream(id: LinkId, fileId: string, name: string, body: NodeJS.ReadableStream, maxBytes: number): Promise<{ path: string; bytes: number; sha256: string }> {
      const dir = paths.filesDir(id)
      await mkdir(dir, { recursive: true })
      const final = bodyPath(id, fileId, name)
      const tmp = final + '.part'
      const m = await meterToFile(tmp, body, maxBytes)
      try { await rename(tmp, final) } catch (e) { await unlink(tmp).catch(() => {}); throw e }
      return { path: final, ...m }
    },
    /**
     * 写进已建好的 transfer 子目录 dir：先写隐藏的临时文件，再用硬链接放到不覆盖任何已有文件的最终名
     * （重名追加 -2、-3…，已有的符号链接也算重名），读者看不到半个文件。
     */
    async writeInto(dir: string, name: string, body: NodeJS.ReadableStream, maxBytes: number): Promise<{ path: string; bytes: number; sha256: string }> {
      const clean = sanitizeFileName(name)
      const tmp = join(dir, '.part-' + randomBytes(6).toString('hex'))
      const m = await meterToFile(tmp, body, maxBytes)
      try {
        for (let n = 1; n <= 1000; n++) {
          const final = join(dir, numbered(clean, n))
          try { await link(tmp, final) } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue
            throw e
          }
          return { path: final, ...m }
        }
        throw new Error('no free file name in ' + dir)
      } finally { await unlink(tmp).catch(() => {}) }
    },
    /** 删除 data 里的本体并追加 deleted 记录；记录保留。重复删除幂等。 */
    async remove(id: LinkId, fileId: string): Promise<void> {
      const rec = await get(id, fileId)
      if (!rec) throw new Error('file not found: ' + fileId)
      // 在 transfer 目录里的本体可能被别的记录共用（同内容重复上传），由调用方判断后删除。
      if (!rec.path) await unlink(bodyPath(id, rec.id, rec.name)).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
      if (!rec.deleted_at) await index(id).append({ ...rec, deleted_at: clock.now().toISOString() })
    },
  }
}
export type FilesStore = ReturnType<typeof createFilesStore>
