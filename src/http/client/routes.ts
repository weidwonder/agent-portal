import { createReadStream } from 'node:fs'
import { T } from '../../guard/texts.js'
import { TooLargeError } from '../../util/errors.js'
import type { ClientFacade } from '../../types/api.js'
import type { LinkRecord } from '../../types/link.js'
import { json, readText, text, type Route, type RouteRequest, type RouteResponse, type RouteTable } from '../router.js'
import { isHuman } from './entry.js'
import { handleUpload } from './upload.js'
import { handleWait, withUrls } from './wait.js'

export interface ClientRouteOptions {
  /** 长轮询单次上限，默认 25 秒。 */
  waitMs?: number
  /** 浏览器对话页提供者：/chat 是页面（req.params.file 缺省），/chat/<文件> 是同目录静态资源，/shared/<文件> 是与管理台共用的 web/shared 资源；未装配时都是 404。 */
  chatPage?: (link: LinkRecord, req: RouteRequest) => RouteResponse | Promise<RouteResponse>
}

const SAY_LIMIT = 1024 * 1024
const HELLO_LIMIT = 4096
const NOT_FOUND = json(404, { error: 'not_found' })

function errorResponse(e: { error: number; self_test?: boolean }): RouteResponse {
  switch (e.error) {
    case 403: return text(403, e.self_test ? T.T11 : T.T02)
    case 410: return text(410, T.T03)
    case 429: return text(429, T.T10)
    case 503: return text(503, T.T01)
    default: return json(401, { error: 'unauthorized' })
  }
}

const num = (v: string | undefined, def: number): number | null => {
  if (v === undefined || v === '') return def
  return /^\d+$/.test(v) ? Number(v) : null
}

/** 监听 A：路径 /l/<令牌>/…；不含管理与代理路由（落到 404）。 */
export function buildClientRoutes(f: ClientFacade, opts: ClientRouteOptions = {}): RouteTable {
  const waitMs = opts.waitMs ?? 25_000

  /** 先解析令牌，再记录请求；业务路由与入口页只在 entry 标记上不同。 */
  const guarded = (entry: boolean, fn: (link: LinkRecord, req: RouteRequest) => Promise<RouteResponse>) =>
    async (req: RouteRequest): Promise<RouteResponse> => {
      const r = await f.resolve(req.params.token, req.ip)
      if ('error' in r) return errorResponse(r)
      // 自测链接只给本机直连：带转发头说明前面有代理，来源 IP 已不可信，按外部来源处理。
      if (r.link.self_test && (req.headers['x-forwarded-for'] || req.headers.forwarded || req.headers['x-real-ip'])) return errorResponse({ error: 403, self_test: true })
      const meta = entry ? {
        path: '/l/<token>' + req.path.slice(('/l/' + req.params.token).length),
        verdict: isHuman({ accept: req.headers.accept, secFetchDest: req.headers['sec-fetch-dest'], query: req.query }) ? 'human' as const : 'ai' as const,
      } : undefined
      await f.noteRequest(r.link, req.ip, req.headers, entry, meta)
      return fn(r.link, req)
    }
  const route = (method: string, pattern: string, entry: boolean, fn: (link: LinkRecord, req: RouteRequest) => Promise<RouteResponse>): Route =>
    ({ method, pattern: '/l/:token' + pattern, handler: guarded(entry, fn) })

  const entryRoute = route('GET', '', true, async (link, req) => {
    const human = isHuman({ accept: req.headers.accept, secFetchDest: req.headers['sec-fetch-dest'], query: req.query })
    const body = await f.entryDocument(link, human ? 'html' : 'md')
    return text(200, body, human ? 'text/html; charset=utf-8' : 'text/markdown; charset=utf-8')
  })

  const hello = route('POST', '/hello', false, async (link, req) => {
    const raw = (await readText(req.body, HELLO_LIMIT)).trim()
    const host = raw.startsWith('host=') ? (new URLSearchParams(raw).get('host') ?? '') : raw
    await f.hello(link, host.trim().slice(0, 100))
    return { status: 204 }
  })

  const say = route('POST', '/say', false, async (link, req) => {
    const body = (await readText(req.body, SAY_LIMIT)).trim()
    if (body === '') return json(400, { error: 'empty' })
    const ids = (req.query.files ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    return json(200, await f.say(link, body, ids, { ip: req.ip }))
  })

  const wait = route('GET', '/wait', false, async (link, req) => {
    const after = num(req.query.after, 0)
    if (after === null) return json(400, { error: 'bad_after' })
    return handleWait(f, link, after, waitMs, req.signal, { ip: req.ip })
  })

  const upload = (method: string): Route => route(method, '/upload', false, (link, req) => handleUpload(f, link, req.query.name, req.body))

  const messages = route('GET', '/messages', false, async (link, req) => {
    const after = num(req.query.after, 0)
    const limit = num(req.query.limit, 50)
    if (after === null || limit === null) return json(400, { error: 'bad_query' })
    const r = await f.messages(link, after, Math.min(Math.max(limit, 1), 200), { ip: req.ip })
    return json(200, { messages: withUrls(r.messages), last_seq: r.last_seq })
  })

  const files = route('GET', '/files/:id/*name', false, async (link, req) => {
    try {
      const file = await f.file(link, req.params.id)
      const disp = "attachment; filename*=UTF-8''" + encodeURIComponent(file.name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
      return { status: 200, headers: { 'content-type': 'application/octet-stream', 'content-length': String(file.bytes), 'content-disposition': disp, 'x-content-type-options': 'nosniff' }, body: createReadStream(file.path) }
    } catch (e) {
      const st = (e as { status?: number }).status
      if (st === 410) return text(410, T.T03)
      if (st === 404 || (e as NodeJS.ErrnoException).code === 'ENOENT') return NOT_FOUND
      throw e
    }
  })

  const chat = (pattern: string): Route => route('GET', pattern, false, async (link, req) => (opts.chatPage ? opts.chatPage(link, req) : NOT_FOUND))

  const table = [entryRoute, hello, say, wait, upload('PUT'), upload('POST'), messages, files, chat('/chat'), chat('/chat/*file'), chat('/shared/*file')]
  // 请求体异常统一在路由层映射：超限 413，其余交给 serve 的 500。
  return table.map((r) => ({
    ...r,
    handler: async (req: RouteRequest) => {
      try { return await r.handler(req) } catch (e) {
        if (e instanceof TooLargeError) return json(413, { error: 'too_large' })
        const status = (e as { status?: unknown } | null)?.status
        if (typeof status === 'number' && status >= 400 && status < 500) return json(status, { error: 'rejected' })
        throw e
      }
    },
  }))
}
