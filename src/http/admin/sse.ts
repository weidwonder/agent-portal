import { PassThrough } from 'node:stream'
import type { RouteResponse } from '../router.js'
import type { AdminFacade } from '../../types/api.js'
import type { Clock } from '../../util/clock.js'

const HEARTBEAT_MS = 15_000

/**
 * GET /stream：把 AdminFacade.subscribe 的 PortalEvent 逐条写成 SSE（`data: <json>`）。
 * 先写一行注释让响应头立即发出；每 15 秒一行心跳注释防代理断流；
 * 客户端断开（signal）时取消订阅与心跳。
 */
export function sseResponse(f: AdminFacade, clock: Clock, signal: AbortSignal): RouteResponse {
  const out = new PassThrough()
  out.write(': ok\n\n')
  const unsubscribe = f.subscribe((e) => { out.write('data: ' + JSON.stringify(e) + '\n\n') })
  let cancelBeat: (() => void) | null = null
  const beat = (): void => { out.write(': ping\n\n'); cancelBeat = clock.setTimer(beat, HEARTBEAT_MS) }
  cancelBeat = clock.setTimer(beat, HEARTBEAT_MS)
  const stop = (): void => { unsubscribe(); cancelBeat?.(); out.end() }
  if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true })
  out.on('close', () => { unsubscribe(); cancelBeat?.() })
  return {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', 'x-accel-buffering': 'no' },
    body: out,
  }
}
