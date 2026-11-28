import { createReadStream } from 'node:fs'
import { json, readText, type Handler, type Route, type RouteRequest, type RouteResponse, type RouteTable } from '../router.js'
import { serveStatic, contentTypeFor } from '../static.js'
import { sseResponse } from './sse.js'
import { buildFileRoutes, type Opener } from './files.js'
import { buildMergeRoutes } from './merge.js'
import type { LoginGuard } from './login.js'
import type { AdminFacade, CreateLinkRequest } from '../../types/api.js'
import type { AskAnswer } from '../../types/ask.js'
import type { LinkId } from '../../types/link.js'
import type { Clock } from '../../util/clock.js'
import { TooLargeError, ValidationError } from '../../util/errors.js'

export const COOKIE_NAME = 'portal_admin'
const BODY_LIMIT = 1024 * 1024

/** 管理接口用到、但 AdminFacade 之外的依赖；由装配层（S12）提供。 */
export interface AdminDeps {
  clock: Clock
  /** 数据目录；往来文件按 links/<id>/files/<file_id>-<名> 取。 */
  dataDir: string
  /** 管理台静态文件根（web/admin）。 */
  webRoot: string
  /** 执行本机 open 命令；测试里换成记录参数的替身。 */
  opener: Opener
  /** 往 SSE 流推一条 notify_test 事件。 */
  notifyTest: () => void
  /** 会话日志尾部；未提供时该接口回 501。 */
  readLog?: (id: LinkId, tail: number) => Promise<string>
  /** 入口请求头记录；未提供时该接口回 501。 */
  requests?: (id: LinkId) => Promise<unknown[]>
  /** 覆盖「恢复暂停」的默认实现（答复暂停求助「恢复并提高上限」）。 */
  unpause?: (id: LinkId) => Promise<void>
  /** GET /me 返回给管理台的能力开关：是否允许建自测链接、直接 claude 运行器是否可选；缺省都为 false。 */
  capabilities?: () => { allow_unconfined: boolean; claude_enabled: boolean; link_limits?: { daily_turns: number; disk_mb: number; file_mb: number; exchange_mb: number } }
  /** 允许的 Host 主机名；默认只放行回环名，挡 DNS 重绑定。 */
  allowedHosts?: string[]
}

class BadRequest extends Error {}

const WRITE = new Set(['POST', 'PUT', 'DELETE', 'PATCH'])
const LOOPBACK = ['127.0.0.1', 'localhost', '[::1]']

function hostname(host: string | undefined): string {
  if (!host) return ''
  return host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0]
}

function sameOrigin(req: RouteRequest): boolean {
  const origin = req.headers.origin; const host = req.headers.host
  if (!origin || !host) return false
  try { return new URL(origin).host === host } catch { return false }
}

function cookieOf(header: string | undefined): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === COOKIE_NAME) return part.slice(i + 1).trim()
  }
  return undefined
}

async function readJson(req: RouteRequest): Promise<Record<string, unknown>> {
  const raw = await readText(req.body, BODY_LIMIT)
  if (raw.trim() === '') return {}
  let v: unknown
  try { v = JSON.parse(raw) } catch { throw new BadRequest('请求体不是合法 JSON') }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new BadRequest('请求体必须是 JSON 对象')
  return v as Record<string, unknown>
}

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''

/** 把门面与校验抛出的异常转成状态码；带数字 status 的异常（如 409 端口池未装）原样透出。 */
function mapError(e: unknown): RouteResponse {
  if (e instanceof BadRequest) return json(400, { error: 'bad_request', message: e.message })
  if (e instanceof ValidationError) return json(422, { error: 'validation', errors: e.errors })
  if (e instanceof TooLargeError) return json(413, { error: 'too_large' })
  const status = (e as { status?: unknown }).status
  if (typeof status === 'number' && status >= 400 && status < 500) return json(status, { error: 'rejected', message: (e as Error).message })
  throw e
}

export function buildAdminRoutes(f: AdminFacade, auth: LoginGuard, deps: AdminDeps): RouteTable {
  const hosts = deps.allowedHosts ?? LOOPBACK
  const api = '/admin/api'

  /** 套 Host 校验、写方法的 Origin 同源校验、异常映射；需要登录的再校验 cookie。 */
  const wrap = (route: Route, needLogin: boolean): Route => {
    const handler: Handler = async (req) => {
      if (!hosts.includes(hostname(req.headers.host))) return json(403, { error: 'forbidden_host' })
      if (WRITE.has(req.method) && !sameOrigin(req)) return json(403, { error: 'forbidden_origin' })
      if (needLogin) {
        const c = cookieOf(req.headers.cookie)
        if (!c || !auth.verify(c)) return json(401, { error: 'unauthorized' })
      }
      try { return await route.handler(req) } catch (e) { return mapError(e) }
    }
    return { ...route, handler }
  }
  const r = (method: string, pattern: string, handler: Handler): Route => ({ method, pattern: api + pattern, handler })

  const setCookie = (value: string, maxAge?: number): string =>
    COOKIE_NAME + '=' + value + '; HttpOnly; SameSite=Strict; Path=/' + (maxAge === undefined ? '' : '; Max-Age=' + maxAge)

  const login: Route = r('POST', '/login', async (req) => {
    const body = await readJson(req)
    const out = await auth.attempt(typeof body.password === 'string' ? body.password : '', deps.clock)
    if (out.ok) return json(200, { ok: true }, { 'set-cookie': setCookie(out.cookie) })
    return json(out.status, { error: out.status === 429 ? 'locked' : 'bad_password' })
  })

  const requireText = (body: Record<string, unknown>, key: string): string => {
    if (!nonEmpty(body[key])) throw new ValidationError([key + ' 不能为空'])
    return body[key] as string
  }

  const guarded: Route[] = [
    r('POST', '/logout', async (req) => {
      const c = cookieOf(req.headers.cookie); if (c) auth.logout(c)
      return json(200, { ok: true }, { 'set-cookie': setCookie('', 0) })
    }),
    r('GET', '/me', async () => {
      const cap = deps.capabilities?.() ?? { allow_unconfined: false, claude_enabled: false }
      return json(200, { ok: true, admin_name: (await f.settings()).admin_name, ...cap })
    }),
    r('GET', '/scenarios', async () => json(200, await f.scenarios())),
    r('GET', '/scenarios/:name/options', async (req) => {
      const { param, ...ctx } = req.query
      if (!nonEmpty(param)) throw new ValidationError(['param 不能为空'])
      return json(200, await f.scenarioOptions(req.params.name, param, ctx))
    }),
    r('POST', '/links', async (req) => {
      const body = await readJson(req)
      return json(201, await f.createLink(body as unknown as CreateLinkRequest))
    }),
    r('GET', '/links', async (req) => json(200, await f.listLinks(req.query.status || undefined))),
    r('GET', '/links/:id', async (req) => json(200, await f.linkDetail(req.params.id))),
    r('POST', '/links/:id/extend', async (req) => {
      const days = (await readJson(req)).days ?? 7
      if (typeof days !== 'number' || !Number.isInteger(days) || days < 1) throw new ValidationError(['days 必须是正整数'])
      await f.extend(req.params.id, days); return json(200, { ok: true })
    }),
    r('POST', '/links/:id/restore', async (req) => { await f.restore(req.params.id); return json(200, { ok: true }) }),
    r('POST', '/links/:id/unpause', async (req) => {
      const link = (await f.linkDetail(req.params.id)).link
      if (!link.paused) return json(409, { error: 'not_paused' })
      if (deps.unpause) await deps.unpause(link.id)
      else await f.answerAsk(link.paused.ask_id, [{ index: 0, selected: ['恢复并提高上限'] }])
      return json(200, { ok: true })
    }),
    r('POST', '/links/:id/revoke', async (req) => { await f.revoke(req.params.id); return json(200, { ok: true }) }),
    r('POST', '/links/:id/retry-prepare', async (req) => { await f.retryPrepare(req.params.id); return json(200, { ok: true }) }),
    r('POST', '/links/:id/ip-lock', async (req) => {
      const locked = (await readJson(req)).locked
      if (typeof locked !== 'boolean') throw new ValidationError(['locked 必须是布尔值'])
      if (locked && !(await f.linkDetail(req.params.id)).link.client.ip) return json(409, { error: 'no_ip', message: '还没有记录到对方 IP，无法锁定' })
      await f.setIpLock(req.params.id, locked); return json(200, { ok: true })
    }),
    r('POST', '/links/:id/say', async (req) => {
      await f.adminSay(req.params.id, requireText(await readJson(req), 'text')); return json(200, { ok: true })
    }),
    r('POST', '/links/:id/takeover', async (req) => {
      const cancel = (await readJson(req)).cancel_ask
      await f.takeover(req.params.id, { cancelAsk: cancel === true }); return json(200, { ok: true })
    }),
    r('POST', '/links/:id/cancel-takeover', async (req) => { await f.cancelTakeover(req.params.id); return json(200, { ok: true }) }),
    r('GET', '/links/:id/release-preview', async (req) => json(200, await f.releasePreview(req.params.id))),
    r('POST', '/links/:id/release', async (req) => {
      const note = (await readJson(req)).note
      await f.release(req.params.id, typeof note === 'string' && note.trim() !== '' ? note : undefined); return json(200, { ok: true })
    }),
    r('GET', '/links/:id/log', async (req) => {
      if (!deps.readLog) return json(501, { error: 'not_available' })
      const n = Number(req.query.tail ?? 200)
      const tail = Number.isFinite(n) ? Math.min(Math.max(Math.trunc(n), 1), 2000) : 200
      return { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: await deps.readLog(req.params.id, tail) }
    }),
    r('GET', '/links/:id/requests', async (req) => deps.requests ? json(200, await deps.requests(req.params.id)) : json(501, { error: 'not_available' })),
    r('GET', '/asks', async (req) => {
      const s = req.query.status
      if (s !== 'pending' && s !== 'history') throw new ValidationError(['status 只能是 pending 或 history'])
      return json(200, await f.asks(s))
    }),
    r('POST', '/asks/:id/answer', async (req) => {
      const answers = (await readJson(req)).answers
      if (!Array.isArray(answers) || answers.length === 0) throw new ValidationError(['answers 必须是非空数组'])
      await f.answerAsk(req.params.id, answers as AskAnswer[]); return json(200, { ok: true })
    }),
    r('GET', '/settings', async () => json(200, await f.settings())),
    r('PUT', '/settings', async (req) => {
      const name = (await readJson(req)).admin_name
      if (typeof name !== 'string' || name.trim() === '' || name.length > 40) throw new ValidationError(['admin_name 必须是 1–40 个字符'])
      return json(200, await f.updateSettings({ admin_name: name.trim() }))
    }),
    r('POST', '/notify-test', async () => { deps.notifyTest(); return json(200, { ok: true }) }),
    r('GET', '/stream', async (req) => sseResponse(f, deps.clock, req.signal)),
    ...buildFileRoutes(f, deps), ...buildMergeRoutes(f),
  ].map((x) => (x.pattern.startsWith(api) ? x : x))

  const statics: Route = {
    method: 'GET', pattern: '/admin/*path',
    handler: async (req) => {
      const hit = serveStatic(deps.webRoot, req.path.replace(/^\/admin\/?/, ''))
      if (!hit) return json(404, { error: 'not_found' })
      return { status: 200, headers: { 'content-type': contentTypeFor(hit.path), 'x-content-type-options': 'nosniff' }, body: createReadStream(hit.path) }
    },
  }
  return [wrap(login, false), ...guarded.map((x) => wrap(x, true)), wrap(statics, false)]
}
