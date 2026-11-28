import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { RouteRequest, RouteTable } from '../../../src/http/agent/routes.js'

/** 把 RouteTable 挂到真实的回环监听上；只服务本切片测试，装配由 S12 负责。 */
export interface TestServer { url: string; close(): Promise<void> }

function match(pattern: string, path: string): Record<string, string> | null {
  const a = pattern.split('/'); const b = path.split('/')
  if (a.length !== b.length) return null
  const params: Record<string, string> = {}
  for (let i = 0; i < a.length; i++) {
    if (a[i].startsWith(':')) params[a[i].slice(1)] = decodeURIComponent(b[i])
    else if (a[i] !== b[i]) return null
  }
  return params
}

export async function serveRoutes(table: RouteTable): Promise<TestServer> {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const ac = new AbortController()
    res.on('close', () => { if (!res.writableFinished) ac.abort() })
    const query: Record<string, string> = {}
    url.searchParams.forEach((v, k) => { query[k] = v })
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(',') : (v ?? '')
    const rr: RouteRequest = { method: req.method ?? 'GET', path: url.pathname, query, headers, body: req, signal: ac.signal }
    void (async () => {
      for (const r of table) {
        if (r.method !== rr.method) continue
        const params = match(r.pattern, rr.path)
        if (!params) continue
        const out = await r.handle(rr, params)
        res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8', ...(out.headers ?? {}) })
        res.end(out.json === undefined ? undefined : JSON.stringify(out.json))
        return
      }
      res.writeHead(404); res.end()
    })().catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
  })
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
  const port = (server.address() as AddressInfo).port
  return { url: 'http://127.0.0.1:' + port, close: () => new Promise<void>((ok) => { server.closeAllConnections(); server.close(() => ok()) }) }
}
