import { request, type IncomingHttpHeaders } from 'node:http'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { TooLargeError } from '../../util/errors.js'
import { json, type RouteRequest, type RouteResponse } from '../router.js'

/** 预览写回的请求体上限：与 scenarios/prd/tools/serve.mjs 的 MAX_BODY 同值，由测试钉住。 */
export const PREVIEW_MAX_BODY = 32 * 1024 * 1024
/** 预览服务的连接空闲超过这么久按不可达处理（尚未响应时回 502）。 */
const UPSTREAM_IDLE_MS = 60_000

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'])
/** 不转给预览服务的请求头：来源相关的转发头（另有全部 x-forwarded-*）与凭据（预览服务用不到）；referer 另行改写。 */
const DROP_REQUEST = new Set(['x-real-ip', 'forwarded', 'cookie', 'authorization', 'referer'])
const dropRequest = (k: string): boolean => DROP_REQUEST.has(k) || k.startsWith('x-forwarded-')
/** 不转回对方的响应头：预览页与对话页同源，预览服务不得替门户的站点写 cookie、扩大 Service Worker 作用域或清站点数据。 */
const DROP_RESPONSE = new Set(['set-cookie', 'service-worker-allowed', 'clear-site-data'])

const BAD_GATEWAY = json(502, { error: 'preview_unreachable' })
const TOO_LARGE = json(413, { error: 'too_large' })

const connectionTokens = (v: string | string[] | undefined): Set<string> =>
  new Set((Array.isArray(v) ? v.join(',') : v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))

/**
 * 把同源的 Referer 改写成预览服务视角的地址：去掉 /pv/<预览密钥> 前缀。
 * prd 预览服务按 Referer 定位写回的是哪个页面；不同源或不在本预览下的 Referer 不转（也就不把对话页地址里的令牌带给预览服务）。
 */
export function previewReferer(ref: string | undefined, host: string | undefined, prefix: string): string | undefined {
  if (!ref || !host) return undefined
  let u: URL
  try { u = new URL(ref) } catch { return undefined }
  if (u.host !== host) return undefined
  if (u.pathname !== prefix && !u.pathname.startsWith(prefix + '/')) return undefined
  return u.protocol + '//' + u.host + (u.pathname.slice(prefix.length) || '/') + u.search
}

class BodyLimit extends Transform {
  private n = 0
  constructor(private readonly max: number) { super() }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.n += chunk.length
    if (this.n > this.max) cb(new TooLargeError(this.max))
    else cb(null, chunk)
  }
}

function responseHeaders(h: IncomingHttpHeaders): Record<string, string> {
  const drop = connectionTokens(h.connection)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined || HOP_BY_HOP.has(k) || drop.has(k) || DROP_RESPONSE.has(k)) continue
    out[k] = Array.isArray(v) ? v.join(', ') : v
  }
  // 预览页的写回靠同源 Referer 找页面；跨站时不带地址。
  out['referrer-policy'] = 'same-origin'
  return out
}

/**
 * 把一个预览请求转发到 http://127.0.0.1:<port><path><原查询串>：请求体与响应体都流式转发，
 * 透传状态码与非逐跳响应头；Host 原样带上（预览服务按它核对同源）。
 * 请求体超过 PREVIEW_MAX_BODY 回 413；连不上、尚未响应就断开或空闲超时回 502。
 */
export function forwardPreview(port: number, req: RouteRequest, path: string, prefix: string): Promise<RouteResponse> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > PREVIEW_MAX_BODY) { req.body.resume(); return Promise.resolve(TOO_LARGE) }
  const drop = connectionTokens(req.headers.connection)
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k) && !drop.has(k) && !dropRequest(k)) headers[k] = v
  const ref = previewReferer(req.headers.referer, req.headers.host, prefix)
  if (ref) headers.referer = ref

  return new Promise((resolve) => {
    let settled = false
    let over = false
    const done = (r: RouteResponse): void => { if (!settled) { settled = true; resolve(r) } }
    const up = request({ host: '127.0.0.1', port, method: req.method, path: path + req.search, headers, timeout: UPSTREAM_IDLE_MS }, (res) => {
      done({ status: res.statusCode ?? 502, headers: responseHeaders(res.headers), body: res })
    })
    up.on('timeout', () => { up.destroy(new Error('preview timeout')) })
    up.on('error', (e) => { done(over || e instanceof TooLargeError ? TOO_LARGE : BAD_GATEWAY) })
    req.signal.addEventListener('abort', () => { up.destroy() }, { once: true })
    if (req.method === 'GET' || req.method === 'HEAD') { up.end(); return }
    const limit = new BodyLimit(PREVIEW_MAX_BODY)
    limit.on('error', () => { over = true })
    pipeline(req.body, limit, up).catch(() => { /* 结果经 up 的 error 或响应回调给出 */ })
  })
}
