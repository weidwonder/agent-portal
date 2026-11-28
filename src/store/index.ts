import type { Clock } from '../util/clock.js'
import { createArtifactsStore } from './artifacts.js'
import { createAsksStore } from './asks.js'
import { createEventsStore } from './events.js'
import { createFilesStore } from './files.js'
import { createLinksStore } from './links.js'
import { createMessagesStore } from './messages.js'
import { dataPaths } from './paths.js'
import { createQueueStore } from './queue.js'
import { createRequestsStore } from './requests.js'
import { createSettingsStore } from './settings.js'
import { createTurnStore } from './turn.js'
import { createUsageStore } from './usage.js'

/** 一次装配全部存储对象；各对象的方法都以 link_id 为参数。 */
export function createStores(dataDir: string, clock: Clock) {
  const paths = dataPaths(dataDir)
  return {
    paths,
    links: createLinksStore(paths),
    messages: createMessagesStore(paths, clock),
    queue: createQueueStore(paths),
    asks: createAsksStore(paths),
    files: createFilesStore(paths, clock),
    artifacts: createArtifactsStore(paths),
    turn: createTurnStore(paths),
    events: createEventsStore(paths, clock),
    requests: createRequestsStore(paths, clock),
    settings: createSettingsStore(paths),
    usage: createUsageStore(paths, clock),
  }
}
export type Stores = ReturnType<typeof createStores>
