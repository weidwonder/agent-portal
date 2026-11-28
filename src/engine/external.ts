import { withLink } from '../util/mutex.js'
import type { LinkId, LinkRecord } from '../types/link.js'
import { EngineError, raiseAlert, type EngineDeps } from './asks.js'

export interface ExternalEvents {
  post(link: LinkRecord, ev: { title: string; text: string; dedupe_key?: string }): Promise<{ queued: boolean; merged: boolean }>
}

const MAX_TEXT = 500
const MAX_TITLE = 60
const RATE_LIMIT = 30
const RATE_WINDOW_MS = 60_000

/** 按字符（非 UTF-16 单元）截断。 */
export const clip = (s: string, max: number): string => { const a = Array.from(s); return a.length > max ? a.slice(0, max).join('') : s }

/**
 * 信封防伪（eng-spec §4.2）：行首（去前导空白后）的「[」「［」若紧接「对方」「管理员」「系统」，括号改写为「〔」；
 * 文字里出现本链接暗号的整串换成 ****。对方文字、事件文字、文件名进入信封前都要过它。
 */
export function neutralizeEnvelope(text: string, tag: string): string {
  const rewritten = text.split('\n').map((line) => line.replace(/^(\s*)[[［](?=对方|管理员|系统)/, '$1〔')).join('\n')
  return tag ? rewritten.split(tag).join('****') : rewritten
}

/**
 * 外部事件入队（eng-spec §4.5）：场景工具上报「某处有新变化」，核心只转成一条带信封的待发条目。
 * 不读事件内容，也不识别事件来自哪个场景。
 */
export function createExternalEvents(deps: EngineDeps): ExternalEvents {
  const { stores, clock } = deps
  const recent = new Map<LinkId, { times: number[]; alertedAt: number }>()

  const admit = async (id: LinkId): Promise<void> => {
    const now = clock.now().getTime()
    const st = recent.get(id) ?? { times: [], alertedAt: -Infinity }
    st.times = st.times.filter((t) => t > now - RATE_WINDOW_MS)
    recent.set(id, st)
    if (st.times.length >= RATE_LIMIT) {
      if (now - st.alertedAt >= RATE_WINDOW_MS) {
        st.alertedAt = now
        await raiseAlert(deps, 'event_flood', id, '外部事件每分钟超过 ' + RATE_LIMIT + ' 条，超出的已丢弃')
      }
      throw new EngineError(429, 'too many events')
    }
    st.times.push(now)
  }

  return {
    async post(link, ev) {
      const result = await withLink(link.id, async () => {
        const cur = await stores.links.get(link.id)
        if (!cur || cur.status !== 'active') throw new EngineError(410, 'link not active')
        await admit(cur.id)
        const body = neutralizeEnvelope(clip(ev.text, MAX_TEXT), cur.envelope_tag)
        if (cur.mode === 'manual') {
          await stores.messages.append(cur.id, { role: 'system', kind: 'event', text: ev.title + '：' + body, file_ids: [], client_visible: false, takeover: true })
          return { queued: false, merged: false }
        }
        const title = neutralizeEnvelope(clip(ev.title.replace(/\s+/g, ' ').trim(), MAX_TITLE), cur.envelope_tag).replace(/\]/g, '］')
        const text = '[系统·' + cur.envelope_tag + ' · 外部事件 · ' + title + '] ' + body
        const ts = clock.now().toISOString()
        const queue = await stores.queue.read(cur.id)
        const same = ev.dedupe_key === undefined ? undefined : queue.find((i) => i.kind === 'external_event' && i.status === 'pending' && i.dedupe_key === ev.dedupe_key)
        if (same) {
          await stores.queue.update(cur.id, same.id, (i) => { i.text = text; i.ts = ts })
          return { queued: true, merged: true }
        }
        await stores.queue.add(cur.id, {
          id: deps.ids.generic('q'), ts, kind: 'external_event', text, file_ids: [], deliver_reply: true, status: 'pending',
          ...(ev.dedupe_key === undefined ? {} : { dedupe_key: ev.dedupe_key }),
        })
        await stores.events.append(cur.id, { kind: 'external_event', text: title })
        return { queued: true, merged: false }
      })
      if (result.queued) await deps.tick(link.id)
      return result
    },
  }
}
