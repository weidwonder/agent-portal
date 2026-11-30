import type { Readable } from 'node:stream'
import type { AgentFacade, RegisterRequest } from '../../types/api.js'
import type { AskRequest } from '../../types/ask.js'
import type { LinkRecord } from '../../types/link.js'
import { TooLargeError, ValidationError } from '../../util/errors.js'
import { TransferError } from '../../workspace/transfer.js'
import { authenticateAgent } from './auth.js'

/** 路由请求：头名小写；body 为未读的请求体流；signal 在客户端断开时取消。 */
export interface RouteRequest {
  method: string; path: string; query: Record<string, string>
  headers: Record<string, string>; body: Readable; signal: AbortSignal
}
export interface RouteResult { status: number; json?: unknown; headers?: Record<string, string> }
/** pattern 用 `:name` 表示单段参数，例如 `/agent/asks/:id`。 */
export interface Route {
  method: string; pattern: string
  handle(req: RouteRequest, params: Record<string, string>): Promise<RouteResult>
}
export type RouteTable = Route[]

export interface AgentRouteOptions {
  /** GET /agent/asks/:id 的 wait 上限与 whoami 的 ask_wait，取配置 limits.ask_cli_wait_seconds。 */
  askCliWaitSeconds?: number
}

const DEFAULT_ASK_WAIT = 100
const JSON_BODY_LIMIT = 256 * 1024
const ACTION_BODY_LIMIT = 64 * 1024

const fail = (status: number, errors: string[]): RouteResult => ({ status, json: { errors } })

async function readJson(body: Readable, limit = JSON_BODY_LIMIT): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const c of body as AsyncIterable<Buffer>) {
    size += c.length
    if (size > limit) throw new TooLargeError(limit)
    chunks.push(c)
  }
  const text = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '')
  try { return JSON.parse(text) } catch { throw new ValidationError(['请求体不是有效的 JSON']) }
}

async function readObject(body: Readable, limit?: number): Promise<Record<string, unknown>> {
  const v = await readJson(body, limit)
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new ValidationError(['请求体必须是 JSON 对象'])
  return v as Record<string, unknown>
}

const isStr = (v: unknown): v is string => typeof v === 'string'

function statusOf(e: unknown): RouteResult {
  if (e instanceof ValidationError) return fail(422, e.errors)
  if (e instanceof TooLargeError) return { status: 413, json: { error: 'too_large' } }
  if (e instanceof TransferError) return { status: 507, json: { error: 'transfer_unavailable', reason: e.code } }
  const s = (e as { status?: unknown } | null)?.status
  if (typeof s === 'number' && s >= 400 && s < 600) return { status: s, json: { error: 'rejected' } }
  return { status: 500, json: { error: 'internal' } } // 内部原因不外露
}

function parseRegister(o: Record<string, unknown>): RegisterRequest {
  const errors: string[] = []
  if (!isStr(o.title)) errors.push('title 必须是字符串')
  if (!isStr(o.note)) errors.push('note 必须是字符串')
  if (o.kind === 'preview') {
    if (typeof o.port !== 'number' || !Number.isInteger(o.port)) errors.push('port 必须是整数')
    if (o.path !== undefined && !isStr(o.path)) errors.push('path 必须是字符串')
    if (errors.length) throw new ValidationError(errors)
    return { kind: 'preview', title: o.title as string, note: o.note as string, port: o.port as number, ...(o.path !== undefined ? { path: o.path as string } : {}) }
  }
  if (o.kind === 'file') {
    if (!isStr(o.file_id) || !o.file_id) errors.push('file_id 必须是非空字符串')
    if (errors.length) throw new ValidationError(errors)
    return { kind: 'file', title: o.title as string, note: o.note as string, file_id: o.file_id as string }
  }
  throw new ValidationError(["kind 只能是 'preview' 或 'file'"])
}

/**
 * 监听 C 的路由表（eng-spec §3.2）。每条路由先鉴权，鉴权失败不触达门面的业务方法；
 * 门面抛出的 ValidationError 对应 422、TooLargeError 对应 413，带数字 status 的错误
 * （如事件超频的 429）按其状态码返回，其余一律 500 且不带内部信息。
 */
export function buildAgentRoutes(f: AgentFacade, opts: AgentRouteOptions = {}): RouteTable {
  const askWait = opts.askCliWaitSeconds ?? DEFAULT_ASK_WAIT

  const route = (method: string, pattern: string, run: (link: LinkRecord, req: RouteRequest, params: Record<string, string>) => Promise<RouteResult>): Route => ({
    method, pattern,
    async handle(req, params) {
      const a = await authenticateAgent(f, req.headers)
      if ('status' in a) return { status: a.status, json: { error: a.status === 401 ? 'unauthorized' : 'gone' } }
      try { return await run(a.link, req, params) } catch (e) { return statusOf(e) }
    },
  })

  return [
    route('POST', '/agent/asks', async (link, req) => {
      const o = await readObject(req.body)
      const r = await f.ask(link, o as unknown as AskRequest)
      return { status: 201, json: r }
    }),
    route('GET', '/agent/asks/:id', async (link, req, p) => {
      const n = Number(req.query.wait)
      const sec = Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), askWait) : 0
      return { status: 200, json: await f.awaitAsk(link, p.id, sec * 1000, req.signal) }
    }),
    route('POST', '/agent/say', async (link, req) => {
      const o = await readObject(req.body)
      if (!isStr(o.text) || o.text === '') return fail(422, ['text 必须是非空字符串'])
      return { status: 200, json: await f.say(link, o.text) }
    }),
    route('PUT', '/agent/files', async (link, req) => {
      const name = req.query.name
      if (!name) return fail(422, ['缺少 name 参数'])
      return { status: 200, json: await f.sendFile(link, name, req.query.note ?? '', req.body) }
    }),
    route('POST', '/agent/artifacts', async (link, req) => {
      const reg = parseRegister(await readObject(req.body))
      return { status: 200, json: await f.registerArtifact(link, reg) }
    }),
    route('POST', '/agent/events', async (link, req) => {
      const o = await readObject(req.body)
      const errors: string[] = []
      if (!isStr(o.title) || !o.title) errors.push('title 必须是非空字符串')
      if (!isStr(o.text) || !o.text) errors.push('text 必须是非空字符串')
      if (o.dedupe_key !== undefined && !isStr(o.dedupe_key)) errors.push('dedupe_key 必须是字符串')
      else if (isStr(o.dedupe_key) && Array.from(o.dedupe_key).length > 80) errors.push('dedupe_key 不能超过 80 个字符')
      if (errors.length) return fail(422, errors)
      const ev = { title: o.title as string, text: o.text as string, ...(isStr(o.dedupe_key) ? { dedupe_key: o.dedupe_key } : {}) }
      return { status: 202, json: await f.postEvent(link, ev) }
    }),
    route('POST', '/agent/actions/:name', async (link, req, p) => {
      const o = await readObject(req.body, ACTION_BODY_LIMIT)
      return { status: 200, json: await f.runAction(link, p.name, o, req.signal) }
    }),
    route('PUT', '/agent/status', async (link, req) => {
      const o = await readObject(req.body)
      let lines: string[]
      if (isStr(o.text)) lines = [o.text]
      else if (Array.isArray(o.lines) && o.lines.every(isStr)) lines = o.lines as string[]
      else return fail(422, ['需要 text（字符串）或 lines（字符串数组）'])
      return { status: 200, json: await f.setStatus(link, lines) }
    }),
    route('POST', '/agent/notices', async (link, req) => {
      const o = await readObject(req.body)
      if (!isStr(o.text) || o.text.trim() === '') return fail(422, ['text 必须是非空字符串'])
      return { status: 200, json: await f.notice(link, o.text) }
    }),
    route('GET', '/agent/whoami', async (link) => ({
      status: 200,
      json: { link_id: link.id, preview_port: link.preview_port, workspace: link.workspace?.root, ask_wait: askWait, file_mb: link.limits.file_mb },
    })),
  ]
}
