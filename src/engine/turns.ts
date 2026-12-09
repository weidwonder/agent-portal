import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { Readable } from 'node:stream'
import { A, renderT13, T } from '../guard/texts.js'
import { recordForbidden } from './forbidden.js'
import type { Stores } from '../store/index.js'
import { storeBody } from '../store/transfer.js'
import type { TurnEngine } from '../types/engine.js'
import { idleAfter, idleTurn } from '../store/turn.js'
import { composeBatch, composeTask, neutralizeEnvelope } from '../tasks/compose.js'
import type { PortalEvent } from '../types/events.js'
import type { LinkId, LinkRecord } from '../types/link.js'
import type { QueueItem, TurnState } from '../types/message.js'
import { type Runner, type RunnerRef, type RunnerStartSpec, RunnerRefused, type TurnSnapshot } from '../types/runner.js'
import type { ScenarioManifest } from '../types/scenario.js'
import type { Clock } from '../util/clock.js'
import type { Ids } from '../util/ids.js'
import { withLink } from '../util/mutex.js'
import type { Alerter } from './lifecycle.js'
import type { UsageGuard } from './usage.js'
import type { AgentLive } from './status.js'


export interface TurnDeps {
  stores: Stores
  clock: Clock
  ids: Ids
  config: { limits: { max_active_turns: number | null; turn_minutes: number } }
  /** 该链接的回合时限（分钟）：场景清单的 limits.turn_minutes 覆盖全局；缺省取 config.limits.turn_minutes。 */
  turnMinutes?(link: LinkRecord): number
  runnerFor(link: LinkRecord): Runner
  /** 起新会话前选座（链接还没有席位时）；选不出返回 null。 */
  selectSeat(link: LinkRecord): Promise<string | null>
  /** 任务书的渲染输入：场景清单、通用说明与场景 instruction（均已渲染）。 */
  taskContext(link: LinkRecord): Promise<{ manifest: ScenarioManifest; texts: { preamble: string; instruction?: string } }>
  /** 组装起会话规格（工作区、限定、守则、入站放行）；task_file 已由引擎写好。 */
  buildSpec(link: LinkRecord, a: { task_text: string; task_file: string; seat: string }): Promise<RunnerStartSpec>
  /** 出站脱敏：返回应当交付的文本（命中时已换成固定等待语并告警）。 */
  scanReply(link: LinkRecord, reply: string): Promise<string>
  /** 场景出站违禁词：返回回复命中的词或片段；没有规则返回空数组。 */
  forbiddenHits(link: LinkRecord, text: string): string[]
  usage: UsageGuard
  alert: Alerter
  emit(e: PortalEvent): void
  /** 轮询间隔，默认核验期 1 秒、回合期 3 秒。 */
  pollMs?: { sending: number; running: number }
}

const VERIFY_MS = 20_000
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000]
const STALE_DETAIL = '会话没有跑新回合：结果的结束时间早于本次发话（多为使用位登录过期，会话恢复失败）'
const ENDED_AT_SKEW_MS = 10_000 // 运行器 ended_at 与发话时刻允许的时钟误差
const ENDED_AT_PRECISION_MS = 1000 // ended_at 是截断到秒的整数：与发话同一秒内分不出先后，宁可当已交付回合走补发
const MAX_REPLY_BYTES = 64 * 1024
const REPLY_HEAD_CHARS = 2000
const GATE = '__turn-gate__'

type StepResult = 'again' | 'stop' | 'finished'

/**
 * 运行器的回合号按会话各自从 1 数起：换会话（丢弃后重起、门户外清掉 session_name 后重起）后新会话又从 1 数。
 * 已交付号 delivered_round 与存档里回复的 turn 都只在记下它的会话内有意义，比较前 MUST 先核对会话名；
 * 整条链接共用一个号会把新会话的回复当成已交付吞掉。
 */
export function deliveredRound(link: LinkRecord, t: TurnState): number {
  const cur = link.agent.session_name
  if (t.delivered_session !== undefined) return t.delivered_session === cur ? t.delivered_round : 0
  // 旧 turn.json 没有 delivered_session：最近一次完成回合晚于当前会话起会话，已交付号才属于当前会话。
  const { started_at: started, last_turn_at: last } = link.agent
  return started && last && Date.parse(last) > Date.parse(started) ? t.delivered_round : 0
}

export function createTurnEngine(d: TurnDeps): TurnEngine & { queuedCount(): number; isQueued(id: LinkId): boolean; agentLive(id: LinkId): AgentLive; retryLimit: number; dispose(): void; whenIdle(): Promise<void> } {
  const { stores } = d
  const now = (): Date => d.clock.now()
  const iso = (): string => now().toISOString()
  const poll = d.pollMs ?? { sending: 1000, running: 3000 }

  const retryAt = new Map<LinkId, number>() // 起会话失败后的下一次尝试时间；进程重启后丢失，立即重试无害
  const timers = new Map<LinkId, () => void>()
  const starting = new Set<LinkId>() // 已通过并发闸门、尚未写下 sending 的链接
  const queued = new Set<LinkId>()
  const timedOut = new Set<string>()
  const background = new Set<Promise<void>>() // 定时器与腾出名额后触发的 tick，whenIdle 等它们结束
  let disposed = false

  function kick(id: LinkId): void {
    const p: Promise<void> = tick(id).catch(() => {}).finally(() => { background.delete(p) })
    background.add(p)
  }

  function schedule(id: LinkId, ms: number): void {
    if (disposed) return
    timers.get(id)?.()
    timers.set(id, d.clock.setTimer(() => { timers.delete(id); kick(id) }, ms))
  }

  const ref = (link: LinkRecord): RunnerRef => ({
    kind: link.runner, name: link.agent.session_name!,
    ...(link.agent.log_path ? { log_path: link.agent.log_path } : {}),
    ...(link.workspace?.inbox ? { inbox_dir: link.workspace.inbox } : {}),
  })

  /** 回合状态的每次变化都推送一次：管理台的代理状态（启动中、干活中、空闲）随它变。 */
  async function setTurn(id: LinkId, t: TurnState): Promise<void> {
    await stores.turn.save(id, t)
    d.emit({ type: 'link_updated', link_id: id })
  }

  async function pendingItems(id: LinkId): Promise<QueueItem[]> {
    return (await stores.queue.read(id)).filter((q) => q.status === 'pending')
  }

  async function batchOf(link: LinkRecord, items: QueueItem[]): Promise<ReturnType<typeof composeBatch>> {
    return composeBatch(link, items, { files: await stores.files.list(link.id) })
  }

  async function markItems(id: LinkId, ids: string[], from: QueueItem['status'][], patch: Partial<QueueItem>, clear: (keyof QueueItem)[] = []): Promise<void> {
    const items = await stores.queue.read(id)
    let changed = false
    for (const it of items) {
      if (ids.includes(it.id) && from.includes(it.status)) {
        Object.assign(it, patch); for (const k of clear) delete it[k]; changed = true
      }
    }
    if (changed) await stores.queue.save(id, items)
  }

  async function sendVisible(link: LinkRecord, text: string): Promise<void> {
    await stores.messages.append(link.id, { role: 'agent', kind: 'chat', text, file_ids: [], client_visible: true, takeover: false })
    d.emit({ type: 'message', link_id: link.id })
  }

  /** also：与置 runner_failed 同一次写入的其他字段（重试用尽时的计数）。 */
  async function setRunnerFailed(link: LinkRecord, code: 'runner_failed', text: string, notifyClient: boolean, also?: (l: LinkRecord) => void): Promise<void> {
    retryAt.delete(link.id)
    // 先记告警再标没起来：管理台读到没起来时失败原因（alert 事件）已在
    await d.alert(code, link.id, text)
    await stores.links.update(link.id, (l) => { also?.(l); l.agent.runner_failed = true })
    if (notifyClient) await sendVisible(link, T.T12)
    d.emit({ type: 'link_updated', link_id: link.id })
  }

  /** 起会话 / 发送 / 会话消失的失败处置：RunnerRefused 立即失败，其余按 5 秒、30 秒、2 分钟退避，用尽后失败并向对方交付 T12。 */
  async function onFailure(link: LinkRecord, err: unknown): Promise<void> {
    const msg = err instanceof Error ? err.message : String(err)
    if (err instanceof RunnerRefused) {
      await setRunnerFailed(link, 'runner_failed', '运行器拒绝启动（' + err.code + '）：' + msg, true)
      return
    }
    const n = link.agent.start_failures + 1
    if (n > RETRY_DELAYS_MS.length) {
      await setRunnerFailed(link, 'runner_failed', '起会话重试 ' + RETRY_DELAYS_MS.length + ' 次仍失败：' + msg, true, (l) => { l.agent.start_failures = n })
      return
    }
    const delay = RETRY_DELAYS_MS[n - 1]
    // 先记下次时间与重试记录再加计数：管理台读到重试中时，次数、下次时间与失败原因已齐
    retryAt.set(link.id, now().getTime() + delay)
    await stores.events.append(link.id, { kind: 'runner_retry', text: '第 ' + n + ' 次失败，' + delay / 1000 + ' 秒后重试：' + msg })
    await stores.links.update(link.id, (l) => { l.agent.start_failures = n })
    schedule(link.id, delay)
    d.emit({ type: 'link_updated', link_id: link.id })
  }

  /** round 涨了但 ended_at 早于本次发话：会话没有真正跑起来，result 还是上一次跑完的旧值。ended_at 缺省不判。 */
  function staleResult(t: TurnState, s: TurnSnapshot): boolean {
    if (s.state !== 'idle' || s.round <= t.round_before || s.ended_at === undefined || !t.sent_at) return false
    return s.ended_at * 1000 < Date.parse(t.sent_at) - ENDED_AT_SKEW_MS
  }

  /** poll 本身出错时按失败处理，并标 pollError：这时会话可能仍在跑，不能当作运行器报告了会话结束。 */
  async function safePoll(link: LinkRecord): Promise<TurnSnapshot & { pollError?: true }> {
    try { return await d.runnerFor(link).poll(ref(link)) } catch (e) {
      return { state: 'failed', round: 0, reply: null, detail: e instanceof Error ? e.message : String(e), pollError: true }
    }
  }

  /** 并发闸门：在 max_active_turns 之内占一个名额。占到返回 true；占不到把链接记进排队集合。 */
  async function acquireSlot(id: LinkId): Promise<boolean> {
    const max = d.config.limits.max_active_turns
    if (max === null) { starting.add(id); return true } // 不限并发也记下「正在起会话」，管理台据此显示启动中
    return withLink(GATE, async () => {
      let busy = starting.size
      for (const l of await stores.links.list()) {
        if (l.id === id || starting.has(l.id)) continue
        if ((await stores.turn.get(l.id)).phase !== 'idle') busy++
      }
      if (busy >= max) return false
      starting.add(id)
      return true
    })
  }

  async function startIdle(link: LinkRecord, t: TurnState): Promise<StepResult> {
    if (link.mode !== 'auto' || link.paused) return 'stop'
    const allPending = await pendingItems(link.id)
    if (allPending.length === 0) { queued.delete(link.id); return 'stop' }
    // 改写要求与补发要求独占一个回合，其余待发条目留在队列等下一回合。
    const solo = allPending.find((q) => q.solo)
    const items = solo ? [solo] : allPending
    const wait = retryAt.get(link.id)
    if (wait !== undefined && now().getTime() < wait) return 'stop'
    if (!(await acquireSlot(link.id))) {
      if (!queued.has(link.id)) { queued.add(link.id); await sendVisible(link, T.T08) }
      return 'stop'
    }
    queued.delete(link.id)
    d.emit({ type: 'link_updated', link_id: link.id }) // 进入起会话（含离开排队）：管理台显示启动中
    try {
      const batch = await batchOf(link, items)
      let roundBefore = 0
      const runner = d.runnerFor(link)
      if (!link.agent.session_name) {
        const seat = link.seat ?? (await d.selectSeat(link))
        if (!seat) {
          await d.alert('no_seat', link.id, '没有可用席位')
          await onFailure(link, new Error('no_seat'))
          return 'stop'
        }
        const ctx = await d.taskContext(link)
        const taskText = composeTask(link, ctx.manifest, batch.text, ctx.texts)
        const taskFile = stores.paths.linkFile(link.id, 'task.md')
        await mkdir(dirname(taskFile), { recursive: true })
        await writeFile(taskFile, taskText)
        let started: RunnerRef
        try {
          started = await runner.start(await d.buildSpec(link, { task_text: taskText, task_file: taskFile, seat }))
        } catch (e) { await onFailure(link, e); return 'stop' }
        // 起会话成功不清零 start_failures：起了就失败的会话每次重试都走这里，清零会让重试永远用不尽；只在回合完成与管理员重试时清零。
        link = await stores.links.update(link.id, (l) => {
          l.agent.session_name = started.name; l.agent.started_at = iso(); l.seat = seat
          delete l.agent.acted_at // 新会话还没做过事；丢弃旧会话之后才落定的代理请求可能留下过它
          if (started.log_path) l.agent.log_path = started.log_path
        })
      } else {
        roundBefore = (await safePoll(link)).round
        try { await runner.send(ref(link), batch.text) } catch (e) { await onFailure(link, e); return 'stop' }
        link = await stores.links.update(link.id, (l) => { l.agent.resumes += 1 })
      }
      retryAt.delete(link.id)
      await markItems(link.id, items.map((i) => i.id), ['pending'], { status: 'sent', batch_id: batch.batch_id })
      // 已交付进度换算到发话的会话上；起算号不低于已交付号：取结果出错时 round 为 0，会把会话报告的已交付回合当成本批的回复。
      const delivered = deliveredRound(link, t)
      await noteLegacyReset(link, t, delivered)
      await setTurn(link.id, {
        phase: 'sending', batch_id: batch.batch_id, item_ids: items.map((i) => i.id), deliver_reply: batch.deliver_reply,
        round_before: Math.max(roundBefore, delivered), sent_at: iso(), verify_deadline: new Date(now().getTime() + VERIFY_MS).toISOString(),
        resend_done: false, delivered_round: delivered, delivered_session: link.agent.session_name!,
      })
      return 'again'
    } finally { starting.delete(link.id) }
  }

  async function stepSending(link: LinkRecord, t: TurnState): Promise<StepResult> {
    const s = await safePoll(link)
    if (staleResult(t, s)) { await handleRunnerFailure(link, t, STALE_DETAIL); return 'stop' }
    if (s.state === 'running' || s.round > t.round_before) { await setTurn(link.id, { ...t, phase: 'running' }); return 'again' }
    if (s.state === 'failed' || s.state === 'gone') { await handleRunnerFailure(link, t, s.detail, { ended: !s.pollError }); return 'stop' }
    if (t.verify_deadline && now().getTime() <= Date.parse(t.verify_deadline)) return 'stop'
    if (!t.resend_done) {
      const items = (await stores.queue.read(link.id)).filter((q) => t.item_ids.includes(q.id))
      const batch = await batchOf(link, items)
      try { await d.runnerFor(link).send(ref(link), '[批次 ' + t.batch_id + '] ' + batch.text) } catch (e) { await handleRunnerFailure(link, t, e instanceof Error ? e.message : String(e)); return 'stop' }
      await setTurn(link.id, { ...t, resend_done: true, verify_deadline: new Date(now().getTime() + VERIFY_MS).toISOString() })
      return 'stop'
    }
    await d.alert('send_unverified', link.id, '批次 ' + t.batch_id + ' 发送后两次核验都没有看到会话在跑') // 先记告警再标没起来，理由同 setRunnerFailed
    await stores.links.update(link.id, (l) => { l.agent.runner_failed = true })
    await setTurn(link.id, { ...t, phase: 'idle', blocked: 'runner_failed' }) // 条目保持 sent；setTurn 已推送
    return 'stop'
  }

  /**
   * 回合中会话失败或消失：本批条目退回 pending、回合回到空闲，再按起会话失败的计数与退避处理。
   * o.ended：运行器报告会话已结束（poll 得到 failed / gone）；poll 出错、旧结果、补发失败都不算，这时会话可能仍在跑。
   * 已结束的会话「干净」——从未完成过回合（turns === 0）且代理没做过外部可见动作（没有 acted_at，见 core/agent.ts#noteActed）——时，
   * 丢掉会话名与席位并记事件，重试（自动退避与管理员重试）按当时额度重新选座起新会话：任务书连同退回的条目重新发出，工作区文件留在原处；
   * 在原会话续聊会一直撞上同一原因（如席位额度用尽）。场景固定席位由选座原样返回。
   * 不干净的照旧续聊原会话：完成过回合的换席位会丢上下文；做过动作的，新会话不知道已发出的话与文件，求助答复与求助期间折叠的对方消息也到不了新会话。
   */
  async function handleRunnerFailure(link: LinkRecord, t: TurnState, detail?: string, o: { ended?: boolean } = {}): Promise<void> {
    await markItems(link.id, t.item_ids, ['sent'], { status: 'pending' }, ['batch_id'])
    await setTurn(link.id, idleAfter(t))
    const cur = o.ended ? await stores.links.get(link.id) : null // 重读：代理接口在回合中途可能刚写下 acted_at
    if (cur && cur.agent.turns === 0 && !cur.agent.acted_at && cur.agent.session_name) {
      await stores.events.append(link.id, {
        kind: 'session_discarded', text: '会话 ' + cur.agent.session_name + '（席位 ' + (cur.seat ?? '无') + '）未完成首个回合即结束，丢弃后重新选座：' + (detail ?? ''),
        data: { session_name: cur.agent.session_name, ...(cur.seat ? { seat: cur.seat } : {}), ...(cur.agent.log_path ? { log_path: cur.agent.log_path } : {}) },
      })
      link = await stores.links.update(link.id, (l) => { delete l.agent.session_name; delete l.agent.started_at; delete l.agent.log_path; delete l.seat })
    } else if (cur && cur.agent.turns === 0 && cur.agent.acted_at) {
      // 留给管理员：这个会话不换席位，原因若是席位额度用尽，该席位恢复前重试仍会失败。
      await stores.events.append(link.id, { kind: 'session_kept', text: '会话 ' + (cur.agent.session_name ?? '') + '（席位 ' + (cur.seat ?? '无') + '）未完成首个回合即结束，代理已对外发过话、文件、求助或宿主动作，保留原会话续聊、不换席位；该席位恢复前重试仍会失败：' + (detail ?? '') })
    }
    await onFailure(link, new Error(detail ?? 'session failed'))
  }

  async function stepRunning(link: LinkRecord, t: TurnState): Promise<StepResult> {
    const s = await safePoll(link)
    if (staleResult(t, s)) { await handleRunnerFailure(link, t, STALE_DETAIL); return 'stop' }
    if (s.state === 'idle' && s.round > t.round_before) {
      const delivered = deliveredRound(link, t)
      if (s.round <= delivered) return deliveredRoundResult(link, t, s, delivered)
      await noteLegacyReset(link, t, delivered)
      await finish(link, t, s); return 'finished'
    }
    if (s.state === 'failed' || s.state === 'gone') { await handleRunnerFailure(link, t, s.detail, { ended: !s.pollError }); return 'stop' }
    const key = link.id + ':' + t.batch_id
    const limitMin = d.turnMinutes?.(link) ?? d.config.limits.turn_minutes
    if (t.sent_at && !timedOut.has(key) && now().getTime() - Date.parse(t.sent_at) > limitMin * 60_000) {
      timedOut.add(key)
      await d.alert('turn_timeout', link.id, '回合已超过 ' + limitMin + ' 分钟仍未结束')
    }
    return 'stop'
  }

  /** 旧 turn.json（没有 delivered_session）的已交付号被判为别的会话、按 0 算时记一条事件，供事后核对判定。 */
  async function noteLegacyReset(link: LinkRecord, t: TurnState, delivered: number): Promise<void> {
    if (t.delivered_session !== undefined || t.delivered_round === 0 || delivered !== 0) return
    await stores.events.append(link.id, {
      kind: 'delivered_round_reset', text: '回合状态没有记会话名，已交付的第 ' + t.delivered_round + ' 回合判为别的会话，会话 ' + (link.agent.session_name ?? '') + ' 的已交付号按 0 算',
      data: { delivered_round: t.delivered_round, ...(link.agent.started_at ? { started_at: link.agent.started_at } : {}), ...(link.agent.last_turn_at ? { last_turn_at: link.agent.last_turn_at } : {}) },
    })
  }

  /** 存档里已有当前会话第 round 回合的代理回复：记了会话名的比会话名；升级前写下的没有会话名，写入时间晚于当前会话起会话的算当前会话的。 */
  async function archivedReply(link: LinkRecord, round: number): Promise<boolean> {
    const session = link.agent.session_name
    const since = link.agent.started_at ? Date.parse(link.agent.started_at) : Infinity
    return (await stores.messages.readAll(link.id)).some((m) => m.role === 'agent' && m.kind === 'chat' && m.turn === round
      && (m.session !== undefined ? m.session === session : Date.parse(m.ts) > since))
  }

  /**
   * 会话报告结束的回合号不超过本会话已交付号（已交付回合的结果）。发话时起算号不低于已交付号，新格式的回合状态走不到这里，
   * 走到即是升级前写下的回合状态（起算号可能为 0）或已交付号记错了会话；到期删除旧格式判定后仍保留作防线。
   * 结束时间早于发话 10 秒以上的已在 staleResult 按运行器失败处置，到不了这里。告警后分两种：
   * - 本批的回复：存档里没有当前会话这一回合的回复，并且结束时间晚于本次发话（多留 ended_at 的精度 1 秒）；结束时间缺省时，
   *   回合号小于已交付号也算（同一会话的回合号只增不减，已交付号必然记错了会话）。按本批的回复交付，已交付号随之改成这一回合号；
   * - 其余（已交付过的回合、在本次发话之前结束的回合、结束时间缺省而回合号等于已交付号）：回合退回 sending、起算号取会话报告的回合号，
   *   走核验与补发：会话跑起新回合照常收尾，补发后仍不跑则告警 send_unverified、置 runner_failed，管理员可重试。
   * 都不在没有交付回复的情况下把本批条目置 done——那会吞掉对方这一批消息。
   */
  async function deliveredRoundResult(link: LinkRecord, t: TurnState, s: TurnSnapshot, delivered: number): Promise<StepResult> {
    const sentMs = t.sent_at ? Date.parse(t.sent_at) : undefined
    const afterSent = s.ended_at !== undefined && sentMs !== undefined && s.ended_at * 1000 > sentMs + ENDED_AT_PRECISION_MS
    const fresh = !(await archivedReply(link, s.round)) && (afterSent || (s.ended_at === undefined && s.round < delivered))
    const facts = '会话 ' + (link.agent.session_name ?? '') + ' 报告第 ' + s.round + ' 回合已结束（结束时间 ' + (s.ended_at === undefined ? '缺省' : new Date(s.ended_at * 1000).toISOString())
      + '，本次发话 ' + (t.sent_at ?? '无') + '，起算号 ' + t.round_before + '），本会话已交付到第 ' + delivered + ' 回合（'
      + (t.delivered_session !== undefined ? '回合状态记的会话 ' + t.delivered_session : '旧回合状态按起会话时间推断') + '）：'
    await d.alert('round_already_delivered', link.id, facts + (fresh ? '判为本批的回复，按批次 ' + (t.batch_id ?? '') + ' 交付' : '判为已交付过的回合，批次 ' + (t.batch_id ?? '') + ' 退回核验与补发'))
    if (fresh) { await finish(link, t, s); return 'finished' }
    await setTurn(link.id, { ...t, phase: 'sending', round_before: s.round, resend_done: false, verify_deadline: new Date(now().getTime() + VERIFY_MS).toISOString() })
    return 'stop'
  }

  /** 违禁词命中：回复不交付，同一会话追加一次改写要求（系统信封、带本会话暗号），并告警。 */
  async function requestRewrite(link: LinkRecord, hits: string[]): Promise<void> {
    const tag = link.envelope_tag
    const text = '[系统·' + tag + ' · 改写要求] ' + neutralizeEnvelope(A.rewriteRequest(hits), tag)
    await stores.queue.add(link.id, { id: d.ids.generic('q'), ts: iso(), kind: 'external_event', text, file_ids: [], deliver_reply: true, status: 'pending', solo: 'rewrite' })
    await stores.links.update(link.id, (l) => { l.rewrite_pending = true })
    await d.alert('outbound_forbidden', link.id, A.outboundForbidden(link.label, hits, false))
  }

  /** T14 发出后追加一次补发要求（每次 T14 最多一条），让代理换说法重发；队列里已有待发的补发要求时不重复追加。 */
  async function requestResend(link: LinkRecord, hits: string[]): Promise<void> {
    if ((await pendingItems(link.id)).some((q) => q.solo === 'resend')) return
    const tag = link.envelope_tag
    const text = '[系统·' + tag + ' · 补发要求] ' + neutralizeEnvelope(A.resendRequest(hits), tag)
    await stores.queue.add(link.id, { id: d.ids.generic('q'), ts: iso(), kind: 'external_event', text, file_ids: [], deliver_reply: true, status: 'pending', solo: 'resend' })
  }

  /** 回合完成（回合号大于本会话已交付号，或已由 deliveredRoundResult 判为本批的回复，这时已交付号改成这一回合号）：脱敏、交付或只存档、条目置 done、计数；接管等待则转 manual。 */
  async function finish(link: LinkRecord, t: TurnState, s: TurnSnapshot): Promise<void> {
    const session = link.agent.session_name!
    const reply = s.reply ?? ''
    if (reply.trim()) {
      if (t.deliver_reply) {
        let text = await d.scanReply(link, reply)
        // 场景违禁词在机密与路径脱敏之后查；机密命中（已换成 T07）不再查。命中：第一次追加改写要求并不发，改写后仍命中发 T14。
        const hits = text === T.T07 ? [] : d.forbiddenHits(link, text)
        if (hits.length > 0) await recordForbidden(stores, link, '回复', hits, text)
        // 补发回合（T14 之后门户追加的补发要求）：仍命中就不再给对方发第二条 T14，回复不交付，告警请管理员人工处理。
        const resendRound = (await stores.queue.read(link.id)).some((q) => t.item_ids.includes(q.id) && q.solo === 'resend')
        const rewrite = hits.length > 0 && !resendRound && !link.rewrite_pending
        const dropped = hits.length > 0 && resendRound
        let sentT14 = false
        if (rewrite) await requestRewrite(link, hits)
        else {
          if (dropped) await d.alert('outbound_forbidden', link.id, A.resendForbidden(link.label, hits))
          else if (hits.length > 0) {
            await d.alert('outbound_forbidden', link.id, A.outboundForbidden(link.label, hits, true))
            text = T.T14
            sentT14 = true
          }
          if (link.rewrite_pending) await stores.links.update(link.id, (l) => { delete l.rewrite_pending })
        }
        const fileIds: string[] = []
        if (!rewrite && !dropped) {
          if (Buffer.byteLength(text) > MAX_REPLY_BYTES) {
            const fileId = d.ids.fileId(); const name = 'reply-' + s.round + '.md'
            const w = await storeBody(stores.files, link, 'agent_to_client', fileId, name, Readable.from([Buffer.from(text)]), Buffer.byteLength(text))
            await stores.files.add(link.id, { id: fileId, name, bytes: w.bytes, sha256: w.sha256, direction: 'agent_to_client', ...(w.transfer ? { path: w.path } : {}) })
            fileIds.push(fileId)
            const all = [...text]
            text = all.slice(0, REPLY_HEAD_CHARS).join('') + '\n\n' + renderT13({ chars: all.length, file: name })
          }
          // 写入回复与记下 delivered_round 之间崩溃时重进：当前会话该回合的回复已在存档里，不再追加第二份；别的会话的同号回复不算。
          if (!(await archivedReply(link, s.round))) {
            await stores.messages.append(link.id, { role: 'agent', kind: 'chat', text, file_ids: fileIds, client_visible: true, takeover: false, turn: s.round, session })
            d.emit({ type: 'message', link_id: link.id })
          }
          if (sentT14) await requestResend(link, hits)
        }
      } else {
        await stores.messages.append(link.id, { role: 'agent', kind: 'chat', text: reply, file_ids: [], client_visible: false, takeover: false, turn: s.round, session })
      }
    } else if (t.deliver_reply && link.rewrite_pending) {
      // 改写回合没有给出回复：待改写标记不留到之后无关的命中上。
      await stores.links.update(link.id, (l) => { delete l.rewrite_pending })
    }
    await markItems(link.id, t.item_ids, ['sent'], { status: 'done' })
    // 先清零重试次数再写空闲：写空闲即推送，这时还带着本轮的重试次数，管理台会把有待发消息的链接错看成「重试中」
    if (link.agent.start_failures > 0) await stores.links.update(link.id, (l) => { l.agent.start_failures = 0 })
    await setTurn(link.id, { ...idleTurn(), delivered_round: s.round, delivered_session: session })
    const elapsed = t.sent_at ? Math.max(0, now().getTime() - Date.parse(t.sent_at)) : 0
    await stores.links.update(link.id, (l) => {
      l.agent.turns += 1; l.agent.running_ms += elapsed; l.agent.last_turn_at = iso()
      if (l.mode === 'takeover_pending') l.mode = 'manual'
      if (l.mode === 'manual') delete l.rewrite_pending
    })
    const after = (await stores.links.get(link.id))!
    if (after.mode === 'manual') {
      // 接管等待期间到达、尚未发出的条目不再交给代理：标 folded 并以 batch_id=takeover 标记，交还时由接管模块并入同步。
      // 改写要求与补发要求只对这一回合的回复有意义，交还后已过期：直接置 done，不并入同步。
      const pend = await pendingItems(link.id)
      await markItems(link.id, pend.filter((q) => q.solo).map((q) => q.id), ['pending'], { status: 'done' })
      await markItems(link.id, pend.filter((q) => !q.solo).map((q) => q.id), ['pending'], { status: 'folded', batch_id: 'takeover' })
    }
    d.emit({ type: 'link_updated', link_id: link.id })
  }

  /** 持链接锁的单次调度；返回本次是否完成了一个回合（调用方在锁外做用量检查）。 */
  async function tickLocked(id: LinkId): Promise<boolean> {
    for (let guard = 0; guard < 8; guard++) {
      const link = await stores.links.get(id)
      if (!link || link.status !== 'active' || link.agent.runner_failed) return false
      const t = await stores.turn.get(id)
      let r: StepResult
      if (t.phase === 'idle') r = await startIdle(link, t)
      else if (t.phase === 'sending') r = await stepSending(link, t)
      else r = await stepRunning(link, t)
      if (r === 'finished') return true
      if (r === 'stop') return false
    }
    return false
  }

  async function tick(id: LinkId): Promise<void> {
    if (disposed) return
    const finished = await withLink(id, () => tickLocked(id))
    if (finished) {
      const link = await stores.links.get(id)
      if (link) await d.usage.afterTurn(link)
      for (const other of [...queued]) if (other !== id) kick(other)
      await tick(id) // 队列里可能又有新条目
      return
    }
    const t = await stores.turn.get(id)
    if (t.phase === 'sending') schedule(id, poll.sending)
    else if (t.phase === 'running') schedule(id, poll.running)
  }

  return {
    tick,
    async onClientMessage(id) {
      const link = await stores.links.get(id)
      if (!link) return
      if (link.paused) {
        await withLink(id, async () => {
          const since = Date.parse(link.paused!.at)
          const told = (await stores.messages.readAll(id)).some((m) => m.text === T.T09 && Date.parse(m.ts) >= since)
          if (!told) await sendVisible(link, T.T09)
        })
      }
      await tick(id)
    },
    queuedCount: () => queued.size,
    isQueued: (id) => queued.has(id),
    agentLive: (id) => ({ starting: starting.has(id), queued: queued.has(id), ...(retryAt.has(id) ? { retry_at: retryAt.get(id)! } : {}) }),
    retryLimit: RETRY_DELAYS_MS.length,
    dispose() { disposed = true; for (const c of timers.values()) c(); timers.clear() },
    async whenIdle() { while (background.size > 0) await Promise.all([...background]) },
  }
}
