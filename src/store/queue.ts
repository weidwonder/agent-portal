import type { LinkId } from '../types/link.js'
import type { QueueItem } from '../types/message.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import type { DataPaths } from './paths.js'

/** 收件队列（queue.json，原子写）。写操作由调用方经 withLink 串行。 */
export function createQueueStore(paths: DataPaths) {
  const read = (id: LinkId): Promise<QueueItem[]> => readJsonOr<QueueItem[]>(paths.linkFile(id, 'queue.json'), [])
  const save = (id: LinkId, items: QueueItem[]): Promise<void> => atomicWriteJson(paths.linkFile(id, 'queue.json'), items)
  return {
    read,
    save,
    async add(id: LinkId, item: QueueItem): Promise<void> {
      await save(id, [...(await read(id)), item])
    },
    async update(id: LinkId, itemId: string, fn: (q: QueueItem) => void): Promise<QueueItem> {
      const items = await read(id)
      const hit = items.find((q) => q.id === itemId)
      if (!hit) throw new Error('queue item not found: ' + itemId)
      fn(hit)
      await save(id, items)
      return hit
    },
  }
}
export type QueueStore = ReturnType<typeof createQueueStore>
