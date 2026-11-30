import { withLink } from '../util/mutex.js'
import { neutralizeEnvelope } from '../tasks/compose.js'
import { A, renderT04, T } from '../guard/texts.js'
import { recordForbidden } from './forbidden.js'
import { EngineError, ValidationError } from '../util/errors.js'
import type { Clock } from '../util/clock.js'
import type { Ids } from '../util/ids.js'
import type { Stores } from '../store/index.js'
import type { AskPoll, ClientFileRef } from '../types/api.js'
import type { AskAnswer, AskCancelReason, AskQuestion, AskRecord, AskRequest } from '../types/ask.js'
import type { AlertCode, PortalEvent } from '../types/events.js'
import type { LinkId, LinkLimits, LinkRecord, UsageLimit } from '../types/link.js'

/** 求助、接管、外部事件、兜底定时器共用的依赖；tick 经回合调度的接口，不引用其实现。 */
export interface EngineDeps {
  stores: Stores
  clock: Clock
  ids: Ids
  emit(e: PortalEvent): void
  tick(id: LinkId): Promise<void>
  adminName(): Promise<string>
  /** 场景为该链接指定的管理员称呼（scenario.json 的 admin_display_name）；没有返回 undefined，等待语用 adminName()。 */
  adminDisplayName(link: LinkRecord): string | undefined
  /** 场景出站违禁词：返回 text 命中的词或片段，没有规则返回空数组。 */
  forbiddenHits(link: LinkRecord, text: string): string[]
  /** 对方可见文字出站前的脱敏（等待语里的槽值来自代理）；缺省原样放行。 */
  scanText(link: LinkRecord, text: string): Promise<string>
  limits: { ask_reminder_minutes: number; ask_escalate_minutes: number; takeover_idle_minutes: number }
}

/** 系统求助的两个固定选项。 */
export const SYSTEM_RESTORE = '恢复并提高上限'
export const SYSTEM_KEEP = '保持暂停'

/** 告警的唯一实现：追加全局 events.log，属于某个链接的再追加该链接的 events.jsonl，最后发 alert 事件。 */
export async function raiseAlert(deps: Pick<EngineDeps, 'stores' | 'emit'>, code: AlertCode, linkId: LinkId | undefined, text: string): Promise<void> {
  const label = linkId ? (await deps.stores.links.get(linkId))?.label : undefined
  await deps.stores.events.log({ type: code, ...(linkId ? { link_id: linkId } : {}), ...(label ? { label } : {}), text })
  if (linkId) await deps.stores.events.append(linkId, { kind: 'alert:' + code, text })
  deps.emit({ type: 'alert', code, link_id: linkId, text })
}

const len = (s: string): number => Array.from(s).length
const TRAILING_PUNCT = /[\s。．.！!？?，,；;、：:…]+$/u
const cleanSlot = (s: string): string => s.trim().replace(TRAILING_PUNCT, '')

function checkSlot(name: 'reason' | 'matter', raw: unknown, max: number, errors: string[]): string {
  if (typeof raw !== 'string') { errors.push(name + ' 必须是文字'); return '' }
  const v = cleanSlot(raw)
  if (v === '') errors.push(name + ' 不能为空')
  else if (len(v) > max) errors.push(name + ' 超过 ' + max + ' 字')
  else if (/[\r\n]/.test(v)) errors.push(name + ' 不能含换行')
  else if (v.includes('`')) errors.push(name + ' 不能含反引号')
  else if (/https?:\/\/|www\./i.test(v)) errors.push(name + ' 不能含网址')
  return v
}

function checkQuestion(q: AskQuestion, i: number, errors: string[]): void {
  const at = '第 ' + (i + 1) + ' 题'
  if (typeof q.header !== 'string' || q.header.trim() === '') errors.push(at + '标题（header）不能为空')
  else if (len(q.header) > 12) errors.push(at + '标题（header）超过 12 字')
  if (typeof q.question !== 'string' || q.question.trim() === '') errors.push(at + '题面不能为空')
  if (q.kind === 'free') {
    if (q.options && q.options.length > 0) errors.push(at + '是 free 题，不能带选项')
    return
  }
  if (q.kind !== 'single' && q.kind !== 'multi') { errors.push(at + '题型必须是 single、multi 或 free'); return }
  const opts = q.options ?? []
  if (opts.length < 2 || opts.length > 4) { errors.push(at + '选项必须是 2–4 个'); return }
  const seen = new Set<string>()
  for (const o of opts) {
    if (typeof o.label !== 'string' || o.label.trim() === '') errors.push(at + '选项标签不能为空')
    else if (seen.has(o.label)) errors.push(at + '选项标签重复：' + o.label)
    seen.add(o.label)
    if (typeof o.description !== 'string' || o.description.trim() === '') errors.push(at + '选项「' + o.label + '」缺说明（description）')
  }
}

/** 校验求助请求；通过时返回清理后的两个槽值，失败抛 ValidationError（逐条原因）。 */
export function validateAsk(req: AskRequest): { reason: string; matter: string } {
  const errors: string[] = []
  const reason = checkSlot('reason', req.reason, 60, errors)
  const matter = checkSlot('matter', req.matter, 40, errors)
  if (req.verb !== '确认' && req.verb !== '处理') errors.push('verb 只能是「确认」或「处理」')
  if (typeof req.background !== 'string') errors.push('background 必须是文字')
  if (!Array.isArray(req.tried) || req.tried.some((t) => typeof t !== 'string')) errors.push('tried 必须是文字列表')
  if (!Array.isArray(req.questions) || req.questions.length < 1 || req.questions.length > 4) errors.push('题数必须是 1–4 题')
  else req.questions.forEach((q, i) => { checkQuestion(q, i, errors) })
  if (errors.length > 0) throw new ValidationError(errors)
  return { reason, matter }
}

/** 校验答复与题目一一对应，返回按题号排序的答复；失败抛 ValidationError。 */
export function validateAnswers(req: AskRequest, answers: AskAnswer[]): AskAnswer[] {
  const errors: string[] = []
  const byIndex = new Map<number, AskAnswer>()
  for (const a of answers) {
    if (byIndex.has(a.index)) errors.push('第 ' + (a.index + 1) + ' 题重复作答')
    byIndex.set(a.index, a)
  }
  const out: AskAnswer[] = []
  req.questions.forEach((q, i) => {
    const at = '第 ' + (i + 1) + ' 题'
    const a = byIndex.get(i)
    if (!a) { errors.push(at + '没有答复'); return }
    const selected = Array.isArray(a.selected) ? a.selected : []
    const labels = new Set((q.options ?? []).map((o) => o.label))
    const other = a.other?.trim() ? a.other.trim() : undefined
    const text = a.text?.trim() ? a.text.trim() : undefined
    if (selected.some((s) => !labels.has(s)) || new Set(selected).size !== selected.length) errors.push(at + '选项标签不合法')
    if (q.kind === 'free') {
      if (!text) errors.push(at + '需要填写文字')
      if (selected.length > 0) errors.push(at + '是自由填写题，不能选选项')
    } else if (q.kind === 'single') {
      if (selected.length > 1) errors.push(at + '单选最多选一个选项')
      else if (selected.length === 0 && !other) errors.push(at + '单选需要选一个选项，或填写「其他」')
    } else {
      if (selected.length < 1 && !a.note?.trim()) errors.push(at + '多选需要至少选一个选项，或填写补充说明')
      if (other) errors.push(at + '多选没有「其他」')
    }
    const rec: AskAnswer = { index: i, selected }
    if (other) rec.other = other
    if (a.note?.trim()) rec.note = a.note.trim()
    if (text) rec.text = text
    out.push(rec)
  })
  for (const k of byIndex.keys()) if (k < 0 || k >= req.questions.length) errors.push('没有第 ' + (k + 1) + ' 题')
  if (errors.length > 0) throw new ValidationError(errors)
  return out
}

export interface AskEngine {
  create(link: LinkRecord, req: AskRequest): Promise<{ ask_id: string; hold_sent: boolean }>
  await(link: LinkRecord, askId: string, waitMs: number, signal: AbortSignal): Promise<AskPoll>
  answer(askId: string, answers: AskAnswer[]): Promise<void>
  /** 管理员在详情页恢复暂停：上限翻倍并继续调度；暂停求助还没结束时等同答「恢复并提高上限」，已答「保持暂停」时直接恢复。 */
  restoreUsage(id: LinkId): Promise<void>
  createSystem(link: LinkRecord, action: AskRecord['system_action']): Promise<AskRecord>
  cancelAll(id: LinkId, reason: AskRecord['cancelled_reason']): Promise<void>
}

const LIMIT_KEY: Record<UsageLimit, keyof LinkLimits> = { daily_turns: 'daily_turns', disk: 'disk_mb', file_size: 'file_mb', exchange_total: 'exchange_mb' }
const LIMIT_NAME: Record<UsageLimit, string> = { daily_turns: '每日回合数', disk: '磁盘占用', file_size: '单个文件大小', exchange_total: '文件往来总量' }

/**
 * 求助生命周期（eng-spec §4.3）。
 * create、answer 自带链接锁；createSystem、cancelAll 不加锁：它们由已持锁的调用方
 * （回合收尾、接管、收回、到期）调用，withLink 不可重入，再加锁会死锁。
 */
export function createAskEngine(deps: EngineDeps): AskEngine {
  const { stores, clock, ids } = deps
  const waiters = new Map<string, Set<() => void>>()
  const wake = (askId: string): void => {
    const set = waiters.get(askId)
    if (!set) return
    waiters.delete(askId)
    for (const f of [...set]) f()
  }
  const nowIso = (): string => clock.now().toISOString()

  const fileRefs = async (linkId: LinkId, fileIds: string[]): Promise<ClientFileRef[]> => {
    const refs: ClientFileRef[] = []
    for (const id of fileIds) {
      const f = await stores.files.get(linkId, id)
      if (f) refs.push({ id: f.id, name: f.name, bytes: f.bytes })
    }
    return refs
  }

  /** 把此刻待发的对方消息随答复交给代理并置 folded；批次号记求助编号，续等时可原样再取。 */
  const foldClientMessages = (linkId: LinkId, askId: string): Promise<{ ts: string; text: string; files: ClientFileRef[] }[]> =>
    withLink(linkId, async () => {
      const q = await stores.queue.read(linkId)
      let changed = false
      const mine = q.filter((i) => {
        if (i.kind === 'chat' && i.status === 'pending') { i.status = 'folded'; i.batch_id = askId; changed = true; return true }
        return i.status === 'folded' && i.batch_id === askId
      })
      if (changed) await stores.queue.save(linkId, q)
      // 对方文字原样进代理前同样做信封防伪（改写伪造的信封行、抹去暗号）。
      const tag = (await stores.links.get(linkId))?.envelope_tag ?? ''
      const out = []
      for (const i of mine) out.push({ ts: i.ts, text: neutralizeEnvelope(i.text, tag), files: await fileRefs(linkId, i.file_ids) })
      return out
    })

  /** 暂停的恢复：把触发暂停的那一项上限翻倍、清暂停标记；调用方持有该链接的锁。 */
  const applyUsageRestore = async (link: LinkRecord): Promise<boolean> => {
    if (!link.paused) return false
    const key = LIMIT_KEY[link.paused.reason]
    await stores.links.update(link.id, (l) => { const v = l.limits[key]; if (v != null) l.limits[key] = v * 2; delete l.paused })
    const u = await stores.usage.get(link.id)
    if (u.paused_reason !== undefined) { delete u.paused_reason; await stores.usage.save(link.id, u) }
    return true
  }

  const engine: AskEngine = {
    async create(link, req) {
      const norm = validateAsk(req)
      return withLink(link.id, async () => {
        const cur = await stores.links.get(link.id)
        if (!cur || cur.status !== 'active') throw new EngineError(410, 'link not active')
        const raw = renderT04({ reason: norm.reason, admin_name: deps.adminDisplayName(cur) ?? await deps.adminName(), verb: req.verb, matter: norm.matter })
        const text = await deps.scanText(cur, raw)
        // 等待语是对方可见的：场景违禁词命中就不发，让代理换个说法重提（机密命中已换成 T07 的不再查）。
        const hits = text === T.T07 ? [] : deps.forbiddenHits(cur, text)
        if (hits.length > 0) {
          await recordForbidden(stores, cur, '求助等待语', hits, text)
          await raiseAlert(deps, 'outbound_forbidden', cur.id, A.outboundForbidden(cur.label, hits, false))
          throw new ValidationError(['求助的原因或事项里有不能对对方说的内容（' + hits.slice(0, 5).join('、') + '），这条求助没有创建。请换成中性的说法重新提问。'])
        }
        const holdNeeded = !(await stores.asks.list(cur.id)).some((a) => a.status === 'pending' && a.origin === 'agent')
        const ts = nowIso()
        const rec: AskRecord = { ...req, reason: norm.reason, matter: norm.matter, id: ids.generic('ask'), ts, status: 'pending', hold_text: text, origin: 'agent' }
        if (holdNeeded) rec.hold_sent_at = ts
        await stores.asks.add(cur.id, rec)
        if (holdNeeded) {
          await stores.messages.append(cur.id, { role: 'agent', kind: 'hold', text, file_ids: [], client_visible: true, takeover: cur.mode === 'manual', ask_id: rec.id })
        }
        await stores.events.append(cur.id, { kind: 'ask_created', text: norm.reason, data: { ask_id: rec.id } })
        await stores.events.log({ type: 'help', link_id: cur.id, label: cur.label, text: norm.reason })
        deps.emit({ type: 'help_new', link_id: cur.id, ask_id: rec.id })
        if (holdNeeded) deps.emit({ type: 'message', link_id: cur.id })
        return { ask_id: rec.id, hold_sent: holdNeeded }
      })
    },

    async await(link, askId, waitMs, signal) {
      const read = async (): Promise<AskRecord> => {
        const a = await stores.asks.get(link.id, askId)
        if (!a) throw new EngineError(404, 'ask not found: ' + askId)
        return a
      }
      let a = await read()
      if (a.status === 'pending' && waitMs > 0 && !signal.aborted) {
        await new Promise<void>((resolve) => {
          let done = false
          const set = waiters.get(askId) ?? new Set<() => void>()
          waiters.set(askId, set)
          const finish = (): void => {
            if (done) return
            done = true
            cancelTimer(); signal.removeEventListener('abort', finish); set.delete(finish)
            resolve()
          }
          set.add(finish)
          const cancelTimer = clock.setTimer(finish, waitMs)
          signal.addEventListener('abort', finish, { once: true })
          if (signal.aborted) finish()
        })
        a = await read()
      }
      if (a.status === 'answered') {
        const client_messages = a.origin === 'agent' ? await foldClientMessages(link.id, askId) : []
        return { status: 'answered', answers: a.answers ?? [], client_messages }
      }
      if (a.status === 'cancelled') return { status: 'cancelled', reason: a.cancelled_reason ?? 'takeover' }
      return { status: 'pending' }
    },

    async answer(askId, answers) {
      let owner: LinkRecord | null = null
      for (const l of await stores.links.list()) if (await stores.asks.get(l.id, askId)) { owner = l; break }
      if (!owner) throw new EngineError(404, 'ask not found: ' + askId)
      const linkId = owner.id
      let restored = false
      await withLink(linkId, async () => {
        const ask = await stores.asks.get(linkId, askId)
        if (!ask || ask.status !== 'pending') throw new ValidationError(['这条求助已经结束'])
        const normalized = validateAnswers(ask, answers)
        const done = await stores.asks.update(linkId, askId, (x) => { x.status = 'answered'; x.answers = normalized; x.answered_at = nowIso() })
        if (done.origin === 'system' && normalized[0].selected[0] === SYSTEM_RESTORE) {
          const cur = await stores.links.get(linkId)
          if (cur?.paused?.ask_id === done.id) restored = await applyUsageRestore(cur)
        }
        await stores.events.append(linkId, { kind: 'ask_answered', text: done.reason, data: { ask_id: askId } })
        deps.emit({ type: 'help_answered', link_id: linkId, ask_id: askId })
        if (restored) deps.emit({ type: 'link_updated', link_id: linkId })
      })
      wake(askId)
      if (restored) await deps.tick(linkId)
    },

    async restoreUsage(id) {
      const link = await stores.links.get(id)
      if (!link?.paused) return
      const ask = await stores.asks.get(id, link.paused.ask_id)
      if (ask?.status === 'pending') { await engine.answer(ask.id, [{ index: 0, selected: [SYSTEM_RESTORE] }]); return }
      let restored = false
      await withLink(id, async () => {
        const cur = await stores.links.get(id)
        if (!cur?.paused) return
        restored = await applyUsageRestore(cur)
        await stores.events.append(id, { kind: 'usage_restored', text: '管理员恢复暂停' })
        deps.emit({ type: 'link_updated', link_id: id })
      })
      if (restored) await deps.tick(id)
    },

    async createSystem(link, action) {
      if (!action) throw new Error('system_action required')
      const ts = nowIso()
      const rec: AskRecord = {
        id: ids.generic('ask'), ts, status: 'pending', origin: 'system', system_action: action, hold_text: '',
        reason: '用量超限', verb: '处理', matter: '链接「' + link.label + '」已暂停',
        background: '链接「' + link.label + '」因「' + LIMIT_NAME[action.limit] + '」超限被暂停。', tried: [],
        questions: [{
          header: '暂停处理', question: '这条链接已暂停，要怎么处理？', kind: 'single',
          options: [
            { label: SYSTEM_RESTORE, description: '把「' + LIMIT_NAME[action.limit] + '」的上限翻倍并恢复链接' },
            { label: SYSTEM_KEEP, description: '链接继续暂停，之后可在详情页重新恢复' },
          ],
        }],
      }
      await stores.asks.add(link.id, rec)
      await stores.events.append(link.id, { kind: 'ask_created', text: rec.reason, data: { ask_id: rec.id, origin: 'system' } })
      await stores.events.log({ type: 'help', link_id: link.id, label: link.label, text: rec.background })
      deps.emit({ type: 'help_new', link_id: link.id, ask_id: rec.id })
      return rec
    },

    async cancelAll(id, reason) {
      const why: AskCancelReason = reason ?? 'takeover'
      const agentOnly = why === 'takeover' || why === 'runner_stopped'
      for (const a of await stores.asks.list(id)) {
        if (a.status !== 'pending' || (agentOnly && a.origin !== 'agent')) continue
        await stores.asks.update(id, a.id, (x) => { x.status = 'cancelled'; x.cancelled_reason = why })
        await stores.events.append(id, { kind: 'ask_cancelled', text: why, data: { ask_id: a.id } })
        deps.emit({ type: 'help_cancelled', link_id: id, ask_id: a.id })
        wake(a.id)
      }
    },
  }
  return engine
}
