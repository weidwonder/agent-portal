import type { ClientFacade, ClientFileRef, ClientFrom, ClientMessage, ClientState } from '../../types/api.js'
import type { LinkRecord } from '../../types/link.js'
import { json, type RouteResponse } from '../router.js'

/** 补全相对基址的下载地址：/files/<id>/<编码名>。 */
export function withUrls(ms: ClientMessage[]): ClientMessage[] {
  const fix = (f: ClientFileRef): ClientFileRef => ({ ...f, url: f.url ?? '/files/' + encodeURIComponent(f.id) + '/' + encodeURIComponent(f.name) })
  return ms.map((m) => ({ ...m, files: m.files.map(fix) }))
}

const stateHeaders = (state: ClientState, link: LinkRecord): Record<string, string> => ({
  'x-portal-state': state, 'x-portal-expires': link.expires_at,
})

/** 长轮询：有新消息 200，否则 204（头带状态与到期时间，只供客户端 AI 判断是否继续等）。 */
export async function handleWait(
  f: ClientFacade, link: LinkRecord, after: number, timeoutMs: number, signal: AbortSignal, from?: ClientFrom,
): Promise<RouteResponse> {
  const r = await f.wait(link, after, timeoutMs, signal, from)
  if (!r || r.messages.length === 0) return { status: 204, headers: stateHeaders(r?.state ?? 'idle', link) }
  return json(200, { messages: withUrls(r.messages), last_seq: r.last_seq, state: r.state, expires_at: link.expires_at })
}
