import { mkdir, readdir } from 'node:fs/promises'
import type { LinkId, LinkRecord, Token } from '../types/link.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import type { DataPaths } from './paths.js'

/**
 * 链接记录（link.json，含 agent_key，权限 0600）。
 * 写操作 MUST 由调用方包在 withLink(id, …) 里；存储层不自带锁，避免与调用方的锁嵌套死锁。
 */
export function createLinksStore(paths: DataPaths) {
  const get = async (id: LinkId): Promise<LinkRecord | null> => readJsonOr<LinkRecord | null>(paths.linkFile(id, 'link.json'), null)
  const write = async (rec: LinkRecord): Promise<void> => {
    await mkdir(paths.link(rec.id), { recursive: true })
    await atomicWriteJson(paths.linkFile(rec.id, 'link.json'), rec, 0o600)
  }
  const list = async (): Promise<LinkRecord[]> => {
    const ids = await readdir(paths.linksDir).catch(() => [] as string[])
    const all = await Promise.all(ids.map((id) => get(id)))
    return all.filter((l): l is LinkRecord => l !== null)
  }
  return {
    get,
    list,
    /** 新建；已存在则抛错。version 置 1。 */
    async create(rec: LinkRecord): Promise<LinkRecord> {
      if (await get(rec.id)) throw new Error('link exists: ' + rec.id)
      const stored = { ...rec, version: 1 }
      await write(stored)
      return stored
    },
    /** 读-改-写：fn 就地修改副本，version +1 后落盘并返回。 */
    async update(id: LinkId, fn: (l: LinkRecord) => void): Promise<LinkRecord> {
      const cur = await get(id)
      if (!cur) throw new Error('link not found: ' + id)
      const next = structuredClone(cur)
      fn(next)
      next.version = cur.version + 1
      await write(next)
      return next
    },
    /** 令牌大小写敏感，精确比对。 */
    async findByToken(token: Token): Promise<LinkRecord | null> {
      return (await list()).find((l) => l.token === token) ?? null
    },
    async findByKey(key: string): Promise<LinkRecord | null> {
      return (await list()).find((l) => l.agent_key === key) ?? null
    },
  }
}
export type LinksStore = ReturnType<typeof createLinksStore>
