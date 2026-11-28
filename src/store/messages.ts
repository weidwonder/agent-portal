import type { LinkId } from '../types/link.js'
import type { MessageRecord } from '../types/message.js'
import type { Clock } from '../util/clock.js'
import { JsonlFile } from '../util/jsonl.js'
import type { DataPaths } from './paths.js'

export type NewMessage = Omit<MessageRecord, 'seq' | 'ts'> & { ts?: string }

/** 往来存档（messages.jsonl，追加写）。seq 每链接从 1 起、永不复用；调用方经 withLink 串行追加。 */
export function createMessagesStore(paths: DataPaths, clock: Clock) {
  const file = (id: LinkId): JsonlFile<MessageRecord> => new JsonlFile<MessageRecord>(paths.linkFile(id, 'messages.jsonl'))
  const lastSeqCache = new Map<LinkId, number>()
  const lastSeq = async (id: LinkId): Promise<number> => {
    const hit = lastSeqCache.get(id)
    if (hit !== undefined) return hit
    const all = await file(id).readAll()
    const n = all.length ? all[all.length - 1].seq : 0
    lastSeqCache.set(id, n)
    return n
  }
  return {
    lastSeq,
    async append(id: LinkId, m: NewMessage): Promise<MessageRecord> {
      const seq = (await lastSeq(id)) + 1
      const rec: MessageRecord = { ...m, seq, ts: m.ts ?? clock.now().toISOString() }
      await file(id).append(rec)
      lastSeqCache.set(id, seq)
      return rec
    },
    readAll: (id: LinkId): Promise<MessageRecord[]> => file(id).readAll(),
    /** seq 大于 after 的消息，最多 limit 条，按 seq 升序。 */
    async after(id: LinkId, after: number, limit: number): Promise<MessageRecord[]> {
      return (await file(id).readAll()).filter((m) => m.seq > after).slice(0, limit)
    },
  }
}
export type MessagesStore = ReturnType<typeof createMessagesStore>
