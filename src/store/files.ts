import { createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { chmod, mkdir, rename, unlink } from 'node:fs/promises'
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
  const list = async (id: LinkId): Promise<FileRecord[]> => {
    const byId = new Map<string, FileRecord>() // Map 保持首次出现的顺序
    for (const r of await index(id).readAll()) byId.set(r.id, r)
    return [...byId.values()]
  }
  const get = async (id: LinkId, fileId: string): Promise<FileRecord | null> => (await list(id)).find((f) => f.id === fileId) ?? null
  return {
    list,
    get,
    bodyPath: (id: LinkId, rec: Pick<FileRecord, 'id' | 'name'>): string => bodyPath(id, rec.id, rec.name),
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
        await rename(tmp, final)
      } catch (e) {
        await unlink(tmp).catch(() => {})
        throw e
      }
      return { path: final, bytes, sha256: hash.digest('hex') }
    },
    /** 删除本体并追加 deleted 记录；记录保留。重复删除幂等。 */
    async remove(id: LinkId, fileId: string): Promise<void> {
      const rec = await get(id, fileId)
      if (!rec) throw new Error('file not found: ' + fileId)
      await unlink(bodyPath(id, rec.id, rec.name)).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e })
      if (!rec.deleted_at) await index(id).append({ ...rec, deleted_at: clock.now().toISOString() })
    },
  }
}
export type FilesStore = ReturnType<typeof createFilesStore>
