import { timingSafeEqual } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import type { LinkId, LinkRecord, Token } from '../types/link.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import type { DataPaths } from './paths.js'

/**
 * 链接记录（link.json，含 agent_key，权限 0600）。
 * 写操作 MUST 由调用方包在 withLink(id, …) 里；存储层不自带锁，避免与调用方的锁嵌套死锁。
 */
const sameSecret = (a: string, b: string): boolean => {
  const x = Buffer.from(a); const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export function createLinksStore(paths: DataPaths) {
  // 令牌与代理密钥创建后不变：内存里记 值 → 链接编号，命中后只读那一条记录；未命中才扫全部目录。
  const byToken = new Map<string, LinkId>()
  const byKey = new Map<string, LinkId>()
  let scanned = false // 已完整扫描过：之后新建的链接由 create 登记进索引，未命中就不必再读盘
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
      byToken.set(stored.token, stored.id); byKey.set(stored.agent_key, stored.id)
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
      const hit = byToken.get(token)
      if (hit) { const l = await get(hit); if (l && sameSecret(l.token, token)) return l }
      if (scanned) return null
      const all = await list()
      for (const l of all) { byToken.set(l.token, l.id); byKey.set(l.agent_key, l.id) }
      scanned = true
      return all.find((l) => sameSecret(l.token, token)) ?? null
    },
    async findByKey(key: string): Promise<LinkRecord | null> {
      const hit = byKey.get(key)
      if (hit) { const l = await get(hit); if (l && sameSecret(l.agent_key, key)) return l }
      if (scanned) return null
      const all = await list()
      for (const l of all) { byToken.set(l.token, l.id); byKey.set(l.agent_key, l.id) }
      scanned = true
      return all.find((l) => sameSecret(l.agent_key, key)) ?? null
    },
  }
}
export type LinksStore = ReturnType<typeof createLinksStore>
