import { createReadStream } from 'node:fs'
import { resolve } from 'node:path'
import { json, type Handler, type Route, type RouteRequest, type RouteResponse, type RouteTable } from '../router.js'
import { serveStatic, contentTypeFor } from '../static.js'
import { sseResponse } from './sse.js'
import { buildFileRoutes, type Opener } from './files.js'
import { buildMergeRoutes } from './merge.js'
import { BadRequest, readJson } from './body.js'
import { SESSION_TTL_MS, passwordProblem, type LoginGuard } from './login.js'
import type { AdminFacade, CreateLinkRequest } from '../../types/api.js'
import type { AskAnswer } from '../../types/ask.js'
import { isPurgeable, PURGEABLE_STATUSES, type LinkId } from '../../types/link.js'
import type { Clock } from '../../util/clock.js'
import { TooLargeError, ValidationError } from '../../util/errors.js'

export const COOKIE_NAME = 'portal_admin'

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
  /** 在宿主上弹一条 macOS 系统通知，返回结果；未提供时该接口回 501。 */
  systemNotifyTest?: () => Promise<'sent' | 'disabled' | 'unsupported' | 'failed'>
  /** 会话日志尾部；未提供时该接口回 501。 */
  readLog?: (id: LinkId, tail: number) => Promise<string>
  /** 入口请求头记录；未提供时该接口回 501。 */
  requests?: (id: LinkId) => Promise<unknown[]>
  /** 覆盖「恢复暂停」的默认实现（答复暂停求助「恢复并提高上限」）。 */
  unpause?: (id: LinkId) => Promise<void>
  /** GET /me 返回给管理台的能力开关：是否允许建自测链接、直接 claude 运行器是否可选；缺省都为 false。 */
  capabilities?: () => { allow_unconfined: boolean; claude_enabled: boolean; link_limits?: { daily_turns: number | null; disk_mb: number; file_mb: number; exchange_mb: number } }
  /** 把新口令散列写进配置文件并让运行中的服务改用它；未提供时 POST /password 回 501。抛错表示没存上。 */
  persistPasswordHash?: (hash: string) => Promise<void>
  /** 往全局 events.log 追加一行；不得带口令或散列。出错只忽略，不影响请求结果。 */
  logEvent?: (e: { type: string; text: string }) => Promise<void>
  /** 允许的 Host 主机名；默认只放行回环名，挡 DNS 重绑定。 */
  allowedHosts?: string[]
}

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
    if (out.ok) return json(200, { ok: true }, { 'set-cookie': setCookie(out.cookie, SESSION_TTL_MS / 1000) })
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
    r('POST', '/password', async (req) => {
      const persist = deps.persistPasswordHash
      if (!persist) return json(501, { error: 'not_available' })
      const body = await readJson(req)
      const current = typeof body.current === 'string' ? body.current : ''
      const next = body.next
      const problem = passwordProblem(next)
      if (problem) throw new ValidationError([problem])
      if (next === current) throw new ValidationError(['新口令不能和当前口令相同'])
      const out = await auth.changePassword({ keepCookie: cookieOf(req.headers.cookie) as string, current, next: next as string, persist }, deps.clock)
      if (!out.ok) return json(out.status, { error: out.status === 429 ? 'locked' : 'bad_password' })
      await deps.logEvent?.({ type: 'admin_password_changed', text: '管理口令已修改' }).catch(() => undefined)
      return json(200, { ok: true })
    }),
    r('GET', '/scenarios', async () => json(200, await f.scenarios())),
    r('GET', '/scenarios/:name/options', async (req) => {
      const { param, ...ctx } = req.query
      if (!nonEmpty(param)) throw new ValidationError(['param 不能为空'])
      return json(200, await f.scenarioOptions(req.params.name, param, ctx))
    }),
    r('GET', '/scenarios/:name/dirs', async (req) => {
      if (!nonEmpty(req.query.param)) throw new ValidationError(['param 不能为空'])
      return json(200, await f.listDirs(req.params.name, req.query.param, req.query.path || undefined, req.query.q || undefined))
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
    r('POST', '/links/purge', async (req) => {
      const body = await readJson(req)
      const { statuses, ids } = body
      if (!Array.isArray(statuses) || statuses.length === 0 || !statuses.every((s) => typeof s === 'string' && isPurgeable(s))) throw new ValidationError(['statuses 只能是 ' + PURGEABLE_STATUSES.join('、') + ' 中的一种或几种'])
      if (ids !== undefined && (!Array.isArray(ids) || !ids.every((x) => typeof x === 'string'))) throw new ValidationError(['ids 必须是字符串数组'])
      return json(200, await f.purgeEnded(statuses as string[], ids as string[] | undefined))
    }),
    r('DELETE', '/links/:id', async (req) => { await f.purge(req.params.id); return json(200, { ok: true }) }),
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
    r('POST', '/notify-system-test', async () => {
      if (!deps.systemNotifyTest) return json(501, { error: 'not_implemented' })
      return json(200, { ok: true, system: await deps.systemNotifyTest() })
    }),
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
  // 与对话页共用的渲染模块与样式在 web/shared（deps.webRoot 是 web/admin）。
  const shared: Route = {
    method: 'GET', pattern: '/shared/*path',
    handler: async (req) => {
      const hit = req.params.path ? serveStatic(resolve(deps.webRoot, '..', 'shared'), req.params.path) : null
      if (!hit) return json(404, { error: 'not_found' })
      return { status: 200, headers: { 'content-type': contentTypeFor(hit.path), 'x-content-type-options': 'nosniff' }, body: createReadStream(hit.path) }
    },
  }
  return [wrap(login, false), ...guarded.map((x) => wrap(x, true)), wrap(statics, false), wrap(shared, false)]
}
