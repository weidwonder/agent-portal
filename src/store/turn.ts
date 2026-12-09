import type { LinkId } from '../types/link.js'
import type { TurnState } from '../types/message.js'
import { atomicWriteJson, readJsonOr } from '../util/atomic.js'
import type { DataPaths } from './paths.js'

export const idleTurn = (): TurnState => ({
  phase: 'idle', item_ids: [], deliver_reply: false, round_before: 0, resend_done: false, delivered_round: 0,
})

/** 回合回到空闲，保留已交付进度（delivered_round 与它所属的会话）。 */
export const idleAfter = (t: TurnState): TurnState => ({
  ...idleTurn(), delivered_round: t.delivered_round, ...(t.delivered_session !== undefined ? { delivered_session: t.delivered_session } : {}),
})

/** 回合状态（turn.json，原子写）；不存在时是空闲态。 */
export function createTurnStore(paths: DataPaths) {
  return {
    get: (id: LinkId): Promise<TurnState> => readJsonOr<TurnState>(paths.linkFile(id, 'turn.json'), idleTurn()),
    save: (id: LinkId, t: TurnState): Promise<void> => atomicWriteJson(paths.linkFile(id, 'turn.json'), t),
  }
}
export type TurnStore = ReturnType<typeof createTurnStore>
