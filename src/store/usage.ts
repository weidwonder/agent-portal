import type { LinkId, UsageState } from '../types/link.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import { type Clock, localDate } from '../util/clock.js'
import type { DataPaths } from './paths.js'

/** 用量计数（usage.json，原子写）；不存在时是今天的零计数。跨日清零由 engine/usage 负责。 */
export function createUsageStore(paths: DataPaths, clock: Clock) {
  return {
    get: (id: LinkId): Promise<UsageState> =>
      readJsonOr<UsageState>(paths.linkFile(id, 'usage.json'), { date: localDate(clock.now()), turns: 0 }),
    save: (id: LinkId, u: UsageState): Promise<void> => atomicWriteJson(paths.linkFile(id, 'usage.json'), u),
  }
}
export type UsageStore = ReturnType<typeof createUsageStore>
