import type { AskRecord } from '../types/ask.js'
import type { LinkId } from '../types/link.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import type { DataPaths } from './paths.js'

/** 求助记录（asks.json，原子写）。写操作由调用方经 withLink 串行。 */
export function createAsksStore(paths: DataPaths) {
  const list = (id: LinkId): Promise<AskRecord[]> => readJsonOr<AskRecord[]>(paths.linkFile(id, 'asks.json'), [])
  const save = (id: LinkId, a: AskRecord[]): Promise<void> => atomicWriteJson(paths.linkFile(id, 'asks.json'), a)
  return {
    list,
    async get(id: LinkId, askId: string): Promise<AskRecord | null> {
      return (await list(id)).find((a) => a.id === askId) ?? null
    },
    async add(id: LinkId, rec: AskRecord): Promise<void> {
      await save(id, [...(await list(id)), rec])
    },
    async update(id: LinkId, askId: string, fn: (a: AskRecord) => void): Promise<AskRecord> {
      const all = await list(id)
      const hit = all.find((a) => a.id === askId)
      if (!hit) throw new Error('ask not found: ' + askId)
      fn(hit)
      await save(id, all)
      return hit
    },
  }
}
export type AsksStore = ReturnType<typeof createAsksStore>
