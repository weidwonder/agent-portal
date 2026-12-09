import { createHash, timingSafeEqual } from 'node:crypto'
import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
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

const tokenHash = (t: string): string => createHash('sha256').update(t).digest('hex')

export function createLinksStore(paths: DataPaths) {
  // 令牌、代理密钥与预览密钥创建后不变：内存里记 值 → 链接编号，命中后只读那一条记录；未命中才扫全部目录。
  // 预览密钥可能在建链接之后才补上（update 时登记）。
  const byToken = new Map<string, LinkId>()
  const byKey = new Map<string, LinkId>()
  const byPreview = new Map<string, LinkId>()
  const index = (l: LinkRecord): void => {
    byToken.set(l.token, l.id); byKey.set(l.agent_key, l.id)
    if (l.preview_key) byPreview.set(l.preview_key, l.id)
  }
  let scanned = false // 已完整扫描过：之后新建的链接由 create 登记进索引，未命中就不必再读盘
  const get = async (id: LinkId): Promise<LinkRecord | null> => readJsonOr<LinkRecord | null>(paths.linkFile(id, 'link.json'), null)
  const write = async (rec: LinkRecord): Promise<void> => {
    await mkdir(paths.link(rec.id), { recursive: true })
    await atomicWriteJson(paths.linkFile(rec.id, 'link.json'), rec, 0o600)
  }
  // 已彻底删除的令牌散列：让旧令牌继续得到 410，而不是 401（401 计入来源 IP 的失败限流）。
  // 缓存的是 Promise：首次加载时并发的调用共用同一个集合。清单损坏（手改、截断）当空集合：不能让未知令牌的请求变成 500 并绕过失败限流。
  let purgedLoad: Promise<Set<string>> | null = null
  const purgedSet = (): Promise<Set<string>> => (purgedLoad ??= readJsonOr<unknown>(paths.purgedTokens, []).then((v) => new Set(Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []), () => new Set<string>()))
  let purgedWrite: Promise<void> = Promise.resolve() // 并发删除时令牌散列的落盘串行，后写的快照不会盖掉先写的

  const list = async (): Promise<LinkRecord[]> => {
    const ids = await readdir(paths.linksDir).catch(() => [] as string[])
    const all = await Promise.all(ids.map((id) => get(id)))
    return all.filter((l): l is LinkRecord => l !== null)
  }
  /** 先查内存索引并核对记录里的值；未命中且还没完整扫描过时扫一遍全部链接、建索引。 */
  async function findBy(map: Map<string, LinkId>, field: (l: LinkRecord) => string | undefined, secret: string): Promise<LinkRecord | null> {
    const match = (l: LinkRecord): boolean => { const v = field(l); return v !== undefined && sameSecret(v, secret) }
    const hit = map.get(secret)
    if (hit) { const l = await get(hit); if (l && match(l)) return l }
    if (scanned) return null
    const all = await list()
    for (const l of all) index(l)
    scanned = true
    return all.find(match) ?? null
  }
  return {
    get,
    list,
    /** 新建；已存在则抛错。version 置 1。 */
    async create(rec: LinkRecord): Promise<LinkRecord> {
      if (await get(rec.id)) throw new Error('link exists: ' + rec.id)
      const stored = { ...rec, version: 1 }
      await write(stored)
      index(stored)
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
      if (next.preview_key) byPreview.set(next.preview_key, next.id)
      return next
    },
    /**
     * 彻底删除：先记下令牌散列，再删整个链接目录并清掉内存索引。调用方 MUST 持该链接的锁、且已停掉会话与工作区。
     * 目录删除失败抛错；此时链接记录仍在，令牌散列已记（链接仍是终态，410 不变）。
     */
    async purge(id: LinkId): Promise<void> {
      const cur = await get(id)
      if (cur) {
        const set = await purgedSet()
        set.add(tokenHash(cur.token))
        const run = purgedWrite.then(async () => { await mkdir(paths.root, { recursive: true }); await atomicWriteJson(paths.purgedTokens, [...set].sort()) })
        purgedWrite = run.catch(() => undefined)
        await run
      }
      // link.json 最后删：中途失败时记录还在，可以再删一次
      const dir = paths.link(id)
      for (const name of await readdir(dir).catch(() => [] as string[])) if (name !== 'link.json') await rm(join(dir, name), { recursive: true, force: true })
      await rm(dir, { recursive: true, force: true })
      for (const m of [byToken, byKey, byPreview]) for (const [k, v] of m) if (v === id) m.delete(k)
    },
    /** 该令牌属于一条已被彻底删除的链接。 */
    async isPurged(token: Token): Promise<boolean> { return (await purgedSet()).has(tokenHash(token)) },
    /** 令牌大小写敏感，精确比对。 */
    findByToken: (token: Token): Promise<LinkRecord | null> => findBy(byToken, (l) => l.token, token),
    findByKey: (key: string): Promise<LinkRecord | null> => findBy(byKey, (l) => l.agent_key, key),
    /** 预览密钥大小写敏感，精确比对；没有预览密钥的链接不会命中。 */
    findByPreviewKey: (key: string): Promise<LinkRecord | null> => findBy(byPreview, (l) => l.preview_key, key),
  }
}
export type LinksStore = ReturnType<typeof createLinksStore>
