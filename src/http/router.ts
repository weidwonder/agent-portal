import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { TooLargeError } from '../util/errors.js'

/** 路由表原语：三个监听（客户端、代理、管理）共用。 */
export interface RouteRequest {
  method: string
  path: string // 已去掉查询串与末尾斜杠
  query: Record<string, string>
  headers: Record<string, string> // 键小写；重复头取第一个
  ip: string
  params: Record<string, string> // 路由模式里的 :名 与 *名
  body: Readable
  /** 客户端断开（响应在写完前关闭）时触发。 */
  signal: AbortSignal
}
export interface RouteResponse {
  status: number
  headers?: Record<string, string>
  body?: string | Uint8Array | Readable
}
export type Handler = (req: RouteRequest) => Promise<RouteResponse>
/** pattern 按 / 分段：`:名` 匹配一段，末段 `*名` 匹配余下全部（可为空）。 */
export interface Route { method: string; pattern: string; handler: Handler }
export type RouteTable = Route[]

export function json(status: number, value: unknown, headers: Record<string, string> = {}): RouteResponse {
  return { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers }, body: JSON.stringify(value) }
}
export function text(status: number, body: string, contentType = 'text/plain; charset=utf-8'): RouteResponse {
  return { status, headers: { 'content-type': contentType }, body }
}

const splitPath = (p: string): string[] => p.split('/').filter((s) => s !== '')

/** 匹配并解码各段；解码后含 / 、反斜杠或 NUL 的段、非法百分号编码一律不匹配。 */
export function matchRoute(table: RouteTable, method: string, path: string): { route: Route; params: Record<string, string> } | null {
  const segs = splitPath(path)
  const decoded: string[] = []
  for (const s of segs) {
    let d: string
    try { d = decodeURIComponent(s) } catch { return null }
    if (d.includes('/') || d.includes('\\') || d.includes('\0')) return null
    decoded.push(d)
  }
  for (const route of table) {
    if (route.method !== method) continue
    const pat = splitPath(route.pattern)
    const params: Record<string, string> = {}
    let ok = true
    for (let i = 0; i < pat.length && ok; i++) {
      const p = pat[i]
      if (p.startsWith('*')) { params[p.slice(1)] = decoded.slice(i).join('/'); if (i !== pat.length - 1) ok = false; return ok ? { route, params } : null }
      if (i >= decoded.length) { ok = false; break }
      if (p.startsWith(':')) params[p.slice(1)] = decoded[i]
      else if (p !== decoded[i]) ok = false
    }
    if (ok && pat.length === decoded.length) return { route, params }
  }
  return null
}

/** 读完请求体为 UTF-8 文本（去 BOM）；超过 limit 字节抛 TooLargeError。 */
export async function readText(body: Readable, limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let n = 0
  for await (const c of body) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(c as string)
    n += b.length
    if (n > limit) { body.resume(); throw new TooLargeError(limit) }
    chunks.push(b)
  }
  let buf = Buffer.concat(chunks)
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) buf = buf.subarray(3)
  return buf.toString('utf8')
}

export function remoteIp(req: IncomingMessage): string {
  const a = req.socket.remoteAddress ?? ''
  return a.startsWith('::ffff:') ? a.slice(7) : a
}

/** 把路由表变成 http 监听器。处理函数抛出的异常一律 500，正文不含内部信息。 */
export function serve(table: RouteTable): RequestListener {
  return (req: IncomingMessage, res: ServerResponse): void => {
    void handle(table, req, res)
  }
}

async function handle(table: RouteTable, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const ac = new AbortController()
  res.on('close', () => { if (!res.writableEnded) ac.abort() })
  try {
    const url = new URL(req.url ?? '/', 'http://local')
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname
    const m = matchRoute(table, req.method ?? 'GET', path)
    if (!m) return send(res, json(404, { error: 'not_found' }))
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v[0] : v
    const out = await m.route.handler({
      method: req.method ?? 'GET', path, query: Object.fromEntries(url.searchParams), headers, ip: remoteIp(req),
      params: m.params, body: req, signal: ac.signal,
    })
    await sendAsync(res, out)
  } catch {
    if (!res.headersSent) send(res, json(500, { error: 'internal' }))
    else res.destroy()
  }
}

function send(res: ServerResponse, out: RouteResponse): void {
  void sendAsync(res, out)
}

async function sendAsync(res: ServerResponse, out: RouteResponse): Promise<void> {
  res.writeHead(out.status, out.headers)
  if (out.body === undefined) { res.end(); return }
  if (typeof out.body === 'string' || out.body instanceof Uint8Array) { res.end(out.body); return }
  await pipeline(out.body, res)
}
