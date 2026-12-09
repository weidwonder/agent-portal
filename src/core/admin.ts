import { readFile, rm } from 'node:fs/promises'
import { A } from '../guard/texts.js'
import { retryRunner } from '../engine/lifecycle.js'
import { type AgentLive, deriveAgentStatus, deriveChatStatus } from '../engine/status.js'
import { renderTemplate } from '../scenario/render.js'
import { scenarioOptions } from '../scenario/options.js'
import { validateParams } from '../scenario/render.js'
import { listDirs, OutsideRootsError } from '../workspace/dirs.js'
import { WorkspaceError } from '../workspace/manager.js'
import type { ActionLogEntry, AdminFacade, AgentInfo, AskView, CreateLinkRequest, LinkActions, LinkDetail, LinkRow, ScenarioCard } from '../types/api.js'
import type { AskRecord } from '../types/ask.js'
import { type AgentStatus, isPurgeable, type LinkLimits, type LinkRecord } from '../types/link.js'
import type { TurnState } from '../types/message.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { HttpError, ValidationError } from '../util/errors.js'
import { withLink } from '../util/mutex.js'
import type { Core } from './context.js'
import { endLink, extendLink, purgeLink, purgeLinks, refreshSelfTestBanner, restoreLink } from './lifecycle.js'
import { clientVars, previewUrl, templateVars } from './vars.js'
import { linkBase } from '../http/client/entry.js'

const DAY = 86_400_000
const TTLS = [1, 7, 14, 30]
const LABEL_MAX = 40
const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const REQUEST_ID_TTL_MS = 10 * 60_000
const LIMIT_KEYS: (keyof LinkLimits)[] = ['daily_turns', 'disk_mb', 'file_mb', 'exchange_mb']

/** 管理台看到的链接：不含代理密钥。 */
const forAdmin = (l: LinkRecord): LinkRecord => ({ ...l, agent_key: '' })

/** 管理门面（监听 B 的业务实现）。 */
export function createAdminFacade(core: Core): AdminFacade & { logTail(id: string, tail: number): Promise<string> } {
  const { stores } = core
  const nowMs = (): number => core.clock.now().getTime()

  const need = async (id: string): Promise<LinkRecord> => {
    const l = await stores.links.get(id)
    if (!l) throw new HttpError(404, 'link not found')
    return l
  }

  /** 工作区准备：成功写回链接字段并转 active；失败转 prepare_failed 并告警。调用方 MUST 已持有该链接的锁。 */
  async function prepare(link: LinkRecord, m: ScenarioManifest): Promise<LinkRecord> {
    try {
      const { preview_port, removed_paths, ...ws } = await core.workspace.prepare(link, m)
      return await stores.links.update(link.id, (l) => {
        l.status = 'active'; l.workspace = ws; l.preview_port = preview_port; l.removed_paths = removed_paths; delete l.prepare_error
      })
    } catch (e) {
      const code = e instanceof WorkspaceError ? e.code : 'prepare_error'
      const failed = await stores.links.update(link.id, (l) => { l.status = 'prepare_failed'; l.prepare_error = code })
      await core.alert('prepare_failed', link.id, '工作区准备失败：' + code + (e instanceof Error ? '（' + e.message.slice(0, 200) + '）' : ''))
      return failed
    }
  }

  function checkTemplates(m: ScenarioManifest, req: CreateLinkRequest, errors: string[]): Promise<void> {
    const draft = { id: 'lk_draft', params: req.params ?? {}, envelope_tag: 'draft0', preview_port: 0, preview_key: 'draft', self_test: !!req.self_test, workspace: undefined } as unknown as LinkRecord
    return (async () => {
      try {
        renderTemplate(await core.scenarioText(m.name, 'instruction.md'), templateVars(core, draft, m))
        renderTemplate(await core.scenarioText(m.name, 'client.md'), clientVars(core, draft, m))
        for (const p of m.access?.ro ?? []) renderTemplate(p, templateVars(core, draft, m))
      } catch (e) {
        if (e instanceof ValidationError) errors.push(...e.errors.map((x) => m.name + ': ' + x)); else throw e
      }
    })()
  }

  /** 失败说明取自该链接事件日志：没起来取最近的 runner_failed / send_unverified 告警，重试中取最近一次自动重试记录（不含管理员重试）。 */
  async function lastFailure(id: string, kinds: (k: string, text: string) => boolean, strip: (t: string) => string): Promise<AgentInfo['error']> {
    const ev = (await stores.events.read(id)).filter((e) => kinds(e.kind, e.text)).at(-1)
    return ev ? { text: strip(ev.text), at: ev.ts } : undefined
  }

  async function agentInfo(l: LinkRecord, agent: AgentStatus, o: { asks: AskRecord[]; turn: TurnState; live: AgentLive }): Promise<AgentInfo> {
    switch (agent) {
      case 'failed': {
        const error = await lastFailure(l.id, (k) => k === 'alert:runner_failed' || k === 'alert:send_unverified', (t) => t)
        return error ? { error } : {}
      }
      case 'retry': {
        const error = await lastFailure(l.id, (k, t) => k === 'runner_retry' && t.startsWith('第 '), (t) => t.slice(t.indexOf('：') + 1))
        const next = o.live.retry_at
        return { retry: { attempt: l.agent.start_failures, total: core.turns.retryLimit, ...(next !== undefined ? { next_at: new Date(next).toISOString() } : {}) }, ...(error ? { error } : {}) }
      }
      case 'paused': return l.paused ? { paused_reason: l.paused.reason } : {}
      case 'help': return { pending_asks: o.asks.filter((a) => a.status === 'pending').length }
      case 'manual': return l.takeover ? { takeover_since: l.takeover.since } : {}
      case 'takeover_pending': return { ...(l.takeover ? { takeover_since: l.takeover.since } : {}), ...(o.turn.phase === 'idle' ? { takeover_interrupted: true as const } : {}) }
      case 'working': return o.turn.sent_at ? { turn_sent_at: o.turn.sent_at } : {}
      case 'idle': return l.agent.last_turn_at ? { last_turn_at: l.agent.last_turn_at } : {}
      default: return {}
    }
  }

  async function row(l: LinkRecord): Promise<LinkRow> {
    const [asks, turn, msgs, queue] = await Promise.all([stores.asks.list(l.id), stores.turn.get(l.id), stores.messages.readAll(l.id), stores.queue.read(l.id)])
    const lastMsg = msgs.length ? msgs[msgs.length - 1].ts : undefined
    const times = [lastMsg, l.client.last_seen].filter((t): t is string => !!t)
    const now = core.clock.now()
    const chat = deriveChatStatus(l, now, { ...(lastMsg ? { last_message_at: lastMsg } : {}), done_after_hours: core.cfg().retention.done_after_hours })
    const live = core.turns.agentLive(l.id)
    const agent = deriveAgentStatus({ link: l, asks, turn, pending: queue.some((q) => q.status === 'pending'), live, now })
    const info = await agentInfo(l, agent, { asks, turn, live })
    return {
      id: l.id, label: l.label,
      client: { ...(l.client.ip ? { ip: l.client.ip } : {}), ...(l.client.host_name ? { host_name: l.client.host_name } : {}) },
      ip_lock: l.ip_lock, scenario: l.scenario, params: l.params, chat_status: chat, agent_status: agent, agent_info: info, status: l.status, created_at: l.created_at,
      ...(times.length ? { last_activity: times.sort().at(-1)! } : {}),
      expires_in_days: Math.max(0, Math.ceil((Date.parse(l.expires_at) - nowMs()) / DAY)),
      self_test: l.self_test,
      queued: core.turns.isQueued(l.id),
      url: linkBase(l, core.cfg()),
      ...(l.progress?.lines[0] !== undefined ? { progress_first: l.progress.lines[0] } : {}),
    }
  }

  /** 合回失败对管理员只给概括原因；git 与文件系统的原始报错（可能含路径、工作区内容）只进该链接的事件日志。 */
  async function mergeGuarded<T>(id: string, fn: () => Promise<T>): Promise<T> {
    try { return await fn() } catch (e) {
      if (e instanceof HttpError || e instanceof ValidationError) throw e
      await stores.events.append(id, { kind: 'merge_failed', text: (e instanceof Error ? e.message : String(e)).slice(0, 2000) })
      throw new ValidationError(['合回失败：工作区里有无法处理的内容，或源仓库拒绝接收；详情已记入该链接的事件日志'])
    }
  }

  /**
   * 管理台每次创建带一个 request_id：同一个 id 的并发或重发只建一条链接，返回同一份结果。
   * 去重只按编号：同编号不同内容的请求也返回第一次的结果，不比较请求体。
   */
  const createdByRequest = new Map<string, { at: number; result: ReturnType<AdminFacade['createLink']> }>()

  async function createLinkOnce(req: CreateLinkRequest): ReturnType<AdminFacade['createLink']> {
    const cfg = core.cfg()
    const pool = core.portPool()
    // 自测链接不分配局域网放行（派发时 allow_inbound 为空），端口池未装不影响它；经门户转发预览时端口池不对外，同样不看（portal.ts 的 refreshPortPool 直接置就绪）。
    if (!pool.ready && !req.self_test) throw new HttpError(409, A.firewallSteps(cfg, pool.missing))
    const errors: string[] = []
    const m = core.scenarios().get(req.scenario)
    if (!m) errors.push('unknown scenario: ' + String(req.scenario))
    if (!TTLS.includes(req.ttl_days)) errors.push('ttl_days must be one of ' + TTLS.join('/'))
    const label = typeof req.label === 'string' ? req.label.trim() : ''
    if (!label) errors.push('label is required')
    else if (Array.from(label).length > LABEL_MAX) errors.push('label exceeds ' + LABEL_MAX + ' characters')
    if (!core.runners().kinds().includes(req.runner)) errors.push('runner not available: ' + String(req.runner))
    if (req.self_test && !cfg.allow_unconfined) errors.push('self_test requires allow_unconfined')
    for (const [k, v] of Object.entries(req.limits ?? {})) {
      const unlimited = k === 'daily_turns' && v === null // 每日回合数 null 表示不限
      if (!LIMIT_KEYS.includes(k as keyof LinkLimits) || (!unlimited && (!Number.isInteger(v) || (v as number) < 1))) errors.push('invalid limit: ' + k)
    }
    const exclude = (req.exclude_paths ?? []).map((p) => (typeof p === 'string' ? p.trim() : '')).filter(Boolean)
    if (exclude.some((p) => p.includes('..') || p.startsWith('/'))) errors.push('exclude_paths must be relative paths inside the project')
    if (m) { errors.push(...validateParams(m, req.params ?? {}, cfg)); await checkTemplates(m, req, errors) }
    if (errors.length > 0 || !m) throw new ValidationError(errors)

    const created = core.clock.now()
    const { turn_minutes: _turnMinutes, ...scenarioLimits } = m.limits ?? {} // 回合时限不是链接用量上限，由回合调度按场景读取
    const base: LinkRecord = {
      id: core.ids.linkId(), token: core.ids.token(), agent_key: core.ids.agentKey(),
      scenario: m.name, params: { ...(req.params ?? {}) }, exclude_paths: exclude, removed_paths: [],
      limits: { ...cfg.link_limits, ...scenarioLimits, ...(req.limits ?? {}) } as LinkLimits,
      envelope_tag: core.ids.envelopeTag(), label, ttl_days: req.ttl_days,
      created_at: created.toISOString(), expires_at: new Date(created.getTime() + req.ttl_days * DAY).toISOString(),
      status: 'preparing', mode: 'auto', runner: req.runner, self_test: !!req.self_test, preview_port: 0, preview_key: core.ids.previewKey(),
      agent: { turns: 0, resumes: 0, running_ms: 0, start_failures: 0, runner_failed: false },
      client: { ips_seen: [] }, ip_lock: { locked: false }, version: 1,
    }
    const stored = await stores.links.create(base)
    const link = await withLink(stored.id, () => prepare(stored, m))
    await stores.events.append(link.id, { kind: 'created', text: link.status })
    core.emit({ type: 'link_updated', link_id: link.id })
    if (link.self_test) await refreshSelfTestBanner(core)
    const url = linkBase(link, cfg)
    return { link: forAdmin(link), url, words: link.self_test ? '' : A.clientWords(url) }

  }

  return {
    async scenarios() {
      return [...core.scenarios().values()].map((m): ScenarioCard => ({ name: m.name, title: m.title, summary: m.summary, card: m.card, params: m.params }))
    },

    async scenarioOptions(name, param, ctx) {
      const m = core.scenarios().get(name)
      if (!m) throw new HttpError(404, 'scenario not found')
      return scenarioOptions(m, param, ctx, core.cfg())
    },

    async listDirs(scenario, param, path, q) {
      const p = core.scenarios().get(scenario)?.params.find((x) => x.key === param)
      if (!p || p.type !== 'dir') throw new HttpError(404, 'dir param not found')
      try { return await listDirs(core.cfg(), p, path, q) } catch (e) {
        if (e instanceof OutsideRootsError) throw new HttpError(403, e.message)
        throw e
      }
    },

    createLink(req) {
      const rid = req.request_id
      if (rid === undefined) return createLinkOnce(req)
      if (typeof rid !== 'string' || !REQUEST_ID_RE.test(rid)) return Promise.reject(new ValidationError(['request_id 必须是 8–64 位的字母、数字、- 或 _']))
      const now = nowMs()
      for (const [k, v] of createdByRequest) if (now - v.at > REQUEST_ID_TTL_MS) createdByRequest.delete(k)
      const hit = createdByRequest.get(rid)
      if (hit) return hit.result
      const result = createLinkOnce(req)
      createdByRequest.set(rid, { at: now, result })
      // 失败不占用 request_id：改正后用同一个 id 重试要能成功。
      result.catch(() => { if (createdByRequest.get(rid)?.result === result) createdByRequest.delete(rid) })
      return result
    },

    async listLinks(scope) {
      const cfg = core.cfg()
      const hideBefore = nowMs() - cfg.retention.ended_list_days * DAY
      const rows: LinkRow[] = []
      for (const l of await stores.links.list()) {
        if (scope !== 'all' && l.ended_at && Date.parse(l.ended_at) < hideBefore) continue
        rows.push(await row(l))
      }
      return rows.sort((a, b) => (b.last_activity ?? '').localeCompare(a.last_activity ?? '') || b.id.localeCompare(a.id))
    },

    async linkDetail(id) {
      const l = await need(id)
      const r = await row(l)
      const [messages, artifacts, files, asks] = await Promise.all([stores.messages.readAll(id), stores.artifacts.list(id), stores.files.list(id), stores.asks.list(id)])
      const live = ['active', 'expired', 'revoked'].includes(l.status)
      const actions: LinkActions = {
        extend: l.status === 'active' || l.status === 'expired',
        restore: l.status === 'revoked',
        revoke: l.status === 'active' || l.status === 'preparing' || l.status === 'prepare_failed',
        retry_prepare: l.status === 'prepare_failed' || (l.status === 'active' && l.agent.runner_failed),
        unpause: !!l.paused,
        takeover: l.status === 'active' && l.mode === 'auto',
        cancel_takeover: l.status === 'active' && l.mode === 'takeover_pending',
        release: l.status === 'active' && l.mode === 'manual',
        ip_lock: !!l.client.ip || l.ip_lock.locked,
        merge_back: !!l.workspace?.repo && (l.status === 'expired' || l.status === 'revoked') && !l.stop_pending,
        purge: isPurgeable(l.status),
      }
      const actionLog: ActionLogEntry[] = (await stores.events.read(id)).filter((e) => e.kind === 'host_action' && e.data).slice(-50)
        .map((e) => ({ ts: e.ts, ...(e.data as Omit<ActionLogEntry, 'ts'>) }))
      // 经门户转发预览时，预览地址按当前配置与预览密钥现算（登记时存下的可能是端口地址）。
      const cfg = core.cfg()
      const shown = cfg.preview_proxy && l.preview_key ? artifacts.map((a) => (a.kind === 'preview' ? { ...a, url: previewUrl(cfg, l, a.path_rel) } : a)) : artifacts
      const detail: LinkDetail = {
        action_log: actionLog,
        link: forAdmin(l), messages, chat_status: r.chat_status, agent_status: r.agent_status, agent_info: r.agent_info, url: r.url, artifacts: shown, ...(cfg.preview_proxy ? { preview_via_portal: true as const } : {}), files, files_dir: l.workspace?.transfer?.dir ?? stores.paths.filesDir(id), asks, actions,
        session: {
          ...(l.agent.session_name ? { name: l.agent.session_name } : {}), ...(l.agent.started_at ? { started_at: l.agent.started_at } : {}),
          turns: l.agent.turns, resumes: l.agent.resumes, running_ms: l.agent.running_ms, runner_failed: l.agent.runner_failed,
          ...(l.agent.log_path ? { log_path: l.agent.log_path } : {}),
        },
      }
      return detail
    },

    extend: (id, days) => extendLink(core, id, days),
    restore: (id) => restoreLink(core, id),
    async revoke(id) {
      await need(id)
      if (!(await endLink(core, id, 'revoked'))) throw new HttpError(409, '链接已经结束')
    },

    async purge(id) { await purgeLink(core, id) },
    purgeEnded: (statuses, ids) => purgeLinks(core, statuses, ids),

    /** 准备失败时重试准备；起会话失败（runner_failed）时重试起会话。 */
    async retryPrepare(id) {
      const l = await need(id)
      if (l.status === 'active' && l.agent.runner_failed) {
        await retryRunner({ stores, engine: core.turns }, id)
        core.emit({ type: 'link_updated', link_id: id }) // 接管中、已暂停或没有待发消息时调度不起会话、不推送，代理状态仍已离开「没起来」
        return
      }
      if (l.status !== 'prepare_failed' && l.status !== 'preparing') throw new HttpError(409, '链接不在准备失败状态')
      const m = core.scenarios().get(l.scenario)
      if (!m) throw new HttpError(409, 'scenario not found')
      await withLink(id, async () => {
        const cur = await stores.links.update(id, (x) => { x.status = 'preparing'; delete x.prepare_error })
        await prepare(cur, m)
      })
      core.emit({ type: 'link_updated', link_id: id })
    },

    async setIpLock(id, locked) {
      await withLink(id, async () => {
        const l = await need(id)
        if (locked && !l.client.ip) throw new HttpError(409, '还没有记录到对方 IP')
        await stores.links.update(id, (x) => { x.ip_lock = locked ? { locked: true, ip: x.client.ip, at: core.clock.now().toISOString() } : { locked: false } })
        await stores.events.append(id, { kind: 'ip_lock', text: locked ? 'locked' : 'unlocked' })
      })
      core.emit({ type: 'link_updated', link_id: id })
    },

    async adminSay(id, text) {
      const t = text.trim()
      if (!t) throw new ValidationError(['text 不能为空'])
      const first = await need(id)
      const safe = await core.scanText(first, t)
      let manual = false
      await withLink(id, async () => {
        const cur = await need(id)
        if (cur.status !== 'active') throw new HttpError(410, 'link not active')
        manual = cur.mode === 'manual'
        const msg = await stores.messages.append(id, { role: 'admin', kind: 'chat', text: safe, file_ids: [], client_visible: true, takeover: manual })
        if (!manual) await stores.queue.add(id, { id: core.ids.generic('q'), ts: msg.ts, kind: 'admin_say', text: t, file_ids: [], msg_seq: msg.seq, deliver_reply: true, status: 'pending' })
      })
      core.emit({ type: 'message', link_id: id })
      if (manual) await core.noteAdminActivity(id); else await core.turns.tick(id)
    },

    takeover: (id, opts) => core.takeover.takeover(id, opts),
    cancelTakeover: (id) => core.takeover.cancelTakeover(id),
    releasePreview: (id) => core.takeover.releasePreview(id),
    release: (id, note) => core.takeover.release(id, note),

    async asks(status) {
      const out: AskView[] = []
      for (const l of await stores.links.list()) {
        for (const a of await stores.asks.list(l.id)) {
          if ((status === 'pending') === (a.status === 'pending')) out.push({ ...a, link_id: l.id, link_label: l.label, link_params: l.params })
        }
      }
      return out.sort((a, b) => b.ts.localeCompare(a.ts))
    },
    answerAsk: (askId, answers) => core.asks.answer(askId, answers),

    async deleteFile(id, fileId) {
      await withLink(id, async () => {
        const rec = await stores.files.get(id, fileId)
        if (!rec) throw new HttpError(404, 'file not found')
        await removeFile(id, rec.id)
      })
      core.emit({ type: 'link_updated', link_id: id })
    },
    async deleteAllFiles(id) {
      await withLink(id, async () => {
        for (const f of await stores.files.list(id)) if (!f.deleted_at) await removeFile(id, f.id)
      })
      core.emit({ type: 'link_updated', link_id: id })
    },

    mergePreview: (id) => withLink(id, () => mergeGuarded(id, async () => core.workspace.mergePreview(await need(id)))),
    async mergeBack(id, digest) {
      const out = await withLink(id, () => mergeGuarded(id, async () => core.workspace.mergeBack(await need(id), digest)))
      await stores.events.append(id, { kind: 'merge_back', text: out.branch !== '' ? out.branch : '复制回原目录 ' + (out.copied ?? 0) + ' 个文件' })
      return out
    },

    async settings() { return { admin_name: await core.adminName() } },
    async updateSettings(s) {
      await stores.settings.update(s)
      return { admin_name: await core.adminName() }
    },

    subscribe: (fn) => core.subscribe(fn),

    async logTail(id, tail) {
      const l = await need(id)
      if (!l.agent.log_path) return ''
      const text = await readFile(l.agent.log_path, 'utf8').catch(() => '')
      return text.split('\n').slice(-tail).join('\n')
    },
  }

  /** 删除往来文件：清本体、记 deleted；收件目录里的副本没有别的未删除记录共用时一并删除。调用方 MUST 已持锁。 */
  async function removeFile(id: string, fileId: string): Promise<void> {
    const rec = (await stores.files.get(id, fileId))!
    await stores.files.remove(id, fileId)
    if (rec.path) {
      const shared = (await stores.files.list(id)).some((f) => f.id !== rec.id && !f.deleted_at && f.path === rec.path)
      if (!shared) await rm(rec.path, { force: true })
    }
    if (rec.workspace_path) {
      const shared = (await stores.files.list(id)).some((f) => f.id !== rec.id && !f.deleted_at && f.workspace_path === rec.workspace_path)
      if (!shared) await rm(rec.workspace_path, { force: true })
    }
  }
}
