import { appendFile, mkdir } from 'node:fs/promises'
import type { LinkEventRecord } from '../types/events.js'
import type { LinkId } from '../types/link.js'
import type { Clock } from '../util/clock.js'
import { JsonlFile } from '../util/jsonl.js'
import type { DataPaths } from './paths.js'

/** 单链接 events.jsonl（状态迁移与运维事件）与全局 events.log（需人处理的事件，单行追加）。 */
export function createEventsStore(paths: DataPaths, clock: Clock) {
  const file = (id: LinkId): JsonlFile<LinkEventRecord> => new JsonlFile<LinkEventRecord>(paths.linkFile(id, 'events.jsonl'))
  return {
    append: (id: LinkId, e: Omit<LinkEventRecord, 'ts'>): Promise<void> =>
      file(id).append({ ts: clock.now().toISOString(), ...e }),
    read: (id: LinkId): Promise<LinkEventRecord[]> => file(id).readAll(),
    /** 追加一行到 events.log：`<ISO 时间> <文字>`；换行折成空格以保持单行。 */
    async log(line: string): Promise<void> {
      await mkdir(paths.root, { recursive: true })
      await appendFile(paths.eventsLog, clock.now().toISOString() + ' ' + line.replace(/[\r\n]+/g, ' ') + '\n')
    },
  }
}
export type EventsStore = ReturnType<typeof createEventsStore>
