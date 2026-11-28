import { stat } from 'node:fs/promises'
import type { LinkId } from '../types/link.js'
import type { Clock } from '../util/clock.js'
import { JsonlFile } from '../util/jsonl.js'
import type { DataPaths } from './paths.js'

const MAX_BYTES = 1024 * 1024

export interface RequestRecord {
  ts?: string; ip: string; path: string; headers: Record<string, string>
  [extra: string]: unknown
}

/** 链接入口请求头记录（requests.jsonl）：单文件上限 1 MiB，满后保留最新一半。 */
export function createRequestsStore(paths: DataPaths, clock: Clock) {
  const file = (id: LinkId): JsonlFile<RequestRecord> => new JsonlFile<RequestRecord>(paths.linkFile(id, 'requests.jsonl'))
  return {
    readAll: (id: LinkId): Promise<RequestRecord[]> => file(id).readAll(),
    async append(id: LinkId, r: RequestRecord): Promise<void> {
      const f = file(id)
      await f.append({ ...r, ts: r.ts ?? clock.now().toISOString() })
      if ((await stat(f.path)).size <= MAX_BYTES) return
      const all = await f.readAll()
      await f.rewrite(all.slice(Math.floor(all.length / 2)))
    },
  }
}
export type RequestsStore = ReturnType<typeof createRequestsStore>
