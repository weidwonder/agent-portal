import { withLink } from '../util/mutex.js'
import type { LinkId } from '../types/link.js'
import type { MessageRecord } from '../types/message.js'
import type { ReleasePreview } from '../types/api.js'
import { neutralizeEnvelope } from '../tasks/compose.js'
import { EngineError } from '../util/errors.js'
import type { AskEngine, EngineDeps } from './asks.js'
import { clip } from './external.js'

export interface TakeoverEngine {
  takeover(id: LinkId, o: { cancelAsk: boolean }): Promise<void>
  /** 接管等待中（takeover_pending）取消接管，回到 auto；已经 manual 的用交还。 */
  cancelTakeover(id: LinkId): Promise<void>
  releasePreview(id: LinkId): Promise<ReleasePreview>
  release(id: LinkId, note?: string): Promise<void>
}

const ROLE_LABEL: Record<string, string> = { client: '对方', admin: '管理员', system: '系统', agent: '代理' }
const SUMMARY_LINE = 120

const sizeText = (n: number): string => (n < 1024 ? n + ' B' : n < 1024 * 1024 ? Math.round(n / 1024) + ' KB' : (n / 1024 / 1024).toFixed(1) + ' MB')
const clock2 = (iso: string): string => { const d = new Date(iso); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') }

/** 管理员在接管期间回复或操作：刷新「最近一次管理员动作」，接管兜底据此重新计时。 */
export async function noteAdminActivity(deps: EngineDeps, id: LinkId): Promise<void> {
  await withLink(id, async () => {
    const l = await deps.stores.links.get(id)
    if (!l?.takeover) return
    const now = deps.clock.now().toISOString()
    await deps.stores.links.update(id, (x) => { if (x.takeover) x.takeover.last_admin_at = now })
  })
}

/** 接管与交还（eng-spec §4.6）。takeover、release 自带链接锁；tick 在锁外调用。 */
export function createTakeoverEngine(deps: EngineDeps, asks: Pick<AskEngine, 'cancelAll'>): TakeoverEngine {
  const { stores, clock, ids } = deps

  /** 接管期间（seq 大于 from_seq 且 takeover=true）的全部往来，附文件名与大小。 */
  const period = async (id: LinkId): Promise<{ msgs: MessageRecord[]; fileNote: Map<string, string> }> => {
    const l = await stores.links.get(id)
    const from = l?.takeover?.from_seq
    const msgs = from === undefined ? [] : (await stores.messages.readAll(id)).filter((m) => m.seq > from && m.takeover)
    const fileNote = new Map<string, string>()
    for (const m of msgs) for (const fid of m.file_ids) {
      const f = await stores.files.get(id, fid)
      if (f) fileNote.set(fid, f.name + '（' + sizeText(f.bytes) + '）')
    }
    return { msgs, fileNote }
  }
  const bodyOf = (m: MessageRecord, fileNote: Map<string, string>): string => {
    const files = m.file_ids.map((f) => fileNote.get(f)).filter((x): x is string => !!x)
    return [m.text, ...files.map((f) => '（附件）' + f)].filter((x) => x !== '').join(' ')
  }

  return {
    async takeover(id, o) {
      await withLink(id, async () => {
        const l = await stores.links.get(id)
        if (!l || l.status !== 'active') throw new EngineError(410, 'link not active')
        if (l.mode !== 'auto') return
        const blocking = (await stores.asks.list(id)).some((a) => a.status === 'pending' && a.origin === 'agent')
        if (blocking && !o.cancelAsk) throw new EngineError(409, '代理正阻塞在一条求助上：先答复，或选择取消求助并接管')
        if (blocking) await asks.cancelAll(id, 'takeover')
        const idle = (await stores.turn.get(id)).phase === 'idle'
        const from_seq = await stores.messages.lastSeq(id)
        const now = clock.now().toISOString()
        await stores.links.update(id, (x) => { x.mode = idle ? 'manual' : 'takeover_pending'; x.takeover = { since: now, from_seq, last_admin_at: now } })
        await stores.events.append(id, { kind: 'takeover', text: idle ? 'manual' : 'takeover_pending' })
        deps.emit({ type: 'link_updated', link_id: id })
      })
    },

    async cancelTakeover(id) {
      await withLink(id, async () => {
        const l = await stores.links.get(id)
        if (!l || l.status !== 'active') throw new EngineError(410, 'link not active')
        if (l.mode !== 'takeover_pending') throw new EngineError(409, '链接不在接管等待中')
        await stores.links.update(id, (x) => { x.mode = 'auto'; delete x.takeover })
        await stores.events.append(id, { kind: 'takeover_cancelled', text: 'auto' })
        deps.emit({ type: 'link_updated', link_id: id })
      })
      await deps.tick(id)
    },

    async releasePreview(id) {
      const { msgs, fileNote } = await period(id)
      const summary = msgs.map((m) => (ROLE_LABEL[m.role] ?? m.role) + '：' + clip(bodyOf(m, fileNote), SUMMARY_LINE)).join('\n')
      return { summary, count: msgs.length }
    },

    async release(id, note) {
      await withLink(id, async () => {
        const l = await stores.links.get(id)
        if (!l || l.status !== 'active') throw new EngineError(410, 'link not active')
        if (l.mode !== 'manual') throw new EngineError(409, '链接不在接管中')
        const { msgs, fileNote } = await period(id)
        const tag = l.envelope_tag
        const trimmed = note?.trim()
        if (msgs.length > 0 || trimmed) {
          const lines = msgs.map((m) => '[' + (ROLE_LABEL[m.role] ?? m.role) + '·' + tag + ' ' + clock2(m.ts) + '] ' + neutralizeEnvelope(bodyOf(m, fileNote), tag))
          if (trimmed) lines.push('[管理员备注·' + tag + '] ' + neutralizeEnvelope(trimmed, tag))
          const text = '[系统·' + tag + ' · 管理员接管期间的往来（共 ' + msgs.length + ' 条），仅同步，回复不会转给对方]\n' + lines.join('\n')
          await stores.queue.add(id, {
            id: ids.generic('q'), ts: clock.now().toISOString(), kind: 'sync', text,
            file_ids: [...new Set(msgs.flatMap((m) => m.file_ids))], deliver_reply: false, status: 'pending',
          })
        }
        // 接管等待期间到达、被回合收尾标 folded（batch_id=takeover）的条目：交还后重新回到待发，随同步条目一起发给代理（批内按时间排序）。
        const queue = await stores.queue.read(id)
        let refolded = false
        for (const it of queue) if (it.status === 'folded' && it.batch_id === 'takeover') { it.status = 'pending'; delete it.batch_id; refolded = true }
        if (refolded) await stores.queue.save(id, queue)
        await stores.messages.append(id, { role: 'system', kind: 'sync', text: '管理员交还，已同步 ' + msgs.length + ' 条往来', file_ids: [], client_visible: false, takeover: false })
        await stores.links.update(id, (x) => { x.mode = 'auto'; delete x.takeover })
        await stores.events.append(id, { kind: 'release', text: '交还 ' + msgs.length + ' 条' })
        deps.emit({ type: 'link_updated', link_id: id })
      })
      await deps.tick(id)
    },
  }
}
