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
    /**
     * 追加一行到 events.log：`时间 | 类型 | link_id | 给谁 | 一句话`（管理员的会话按此格式监听，属于接口）。
     * 类型是 AlertCode（含 hosted_service_failed）、help、admin_password_changed、system_notify_failed（系统通知发送失败）或 link_purged（彻底删除链接，给谁写链接名）；不属于某个链接的事件，link_id 与给谁写 -；各字段里的换行折成空格、竖线换成全角，保证单行且可按 " | " 切分。
     */
    async log(e: { type: string; link_id?: string; label?: string; text: string }): Promise<void> {
      const field = (s: string | undefined): string => (s ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '｜').trim() || '-'
      await mkdir(paths.root, { recursive: true })
      await appendFile(paths.eventsLog, [clock.now().toISOString(), field(e.type), field(e.link_id), field(e.label), field(e.text)].join(' | ') + '\n')
    },
  }
}
export type EventsStore = ReturnType<typeof createEventsStore>
