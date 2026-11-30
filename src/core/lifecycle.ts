import type { PurgeResult } from '../types/api.js'
import { isPurgeable, PURGEABLE_STATUSES, type LinkRecord } from '../types/link.js'
import { HttpError, ValidationError } from '../util/errors.js'
import { withLink } from '../util/mutex.js'
import { probePreview } from './agent.js'
import type { Core } from './context.js'

const DAY = 86_400_000
const HOUR = 3_600_000
const PROBE_INTERVAL_MS = 60_000
/** 定时器每分钟触发，实际间隔会在 60 秒上下抖动；差一点不到 60 秒也算到点，避免隔轮才测。 */
const PROBE_JITTER_MS = 1_000
/** 停会话重试的升级告警：第 5 次、第 30 次，之后每 60 次失败重发一次。 */
const STOP_ESCALATE_AT = [5, 30]
const STOP_ESCALATE_EVERY = 60
const PREVIEW_ALERT_INTERVAL_MS = HOUR

const ENDABLE: LinkRecord['status'][] = ['active', 'preparing', 'prepare_failed']

/** 是否还有未结束的自测链接：管理台红条据此显示或撤下。 */
export async function refreshSelfTestBanner(core: Core): Promise<void> {
  const on = (await core.stores.links.list()).some((l) => l.self_test && (l.status === 'active' || l.status === 'preparing' || l.status === 'prepare_failed'))
  core.emit({ type: 'selftest_banner', on })
}

/**
 * 到期或收回：状态置终态、定清理时间、取消全部求助、停会话。
 * 取消求助要在链接锁内（cancelAll 不加锁）；停会话是外部命令，放在锁外，失败只告警，清理时会再停一次。
 */
export async function endLink(core: Core, id: string, reason: 'expired' | 'revoked'): Promise<LinkRecord | null> {
  const now = core.clock.now()
  const ended = await withLink(id, async () => {
    const cur = await core.stores.links.get(id)
    if (!cur || !ENDABLE.includes(cur.status)) return null
    const keepMs = core.cfg().retention.workspace_days * DAY
    const next = await core.stores.links.update(id, (l) => {
      l.status = reason; l.ended_at = now.toISOString(); l.ended_reason = reason
      l.cleanup_at = new Date(now.getTime() + keepMs).toISOString()
      delete l.paused
    })
    await core.asks.cancelAll(id, reason)
    await core.stores.events.append(id, { kind: reason, text: reason })
    core.emit({ type: 'link_updated', link_id: id })
    return next
  })
  if (!ended) return null
  if (!(await core.stopSession(ended))) await markStopPending(core, id, true)
  await core.hosted.stop(id)
  core.actions.cancelLink(id)
  if (reason === 'expired') await core.alert('expired', id, '链接已到期')
  await refreshSelfTestBanner(core)
  return ended
}

async function markStopPending(core: Core, id: string, pending: boolean): Promise<void> {
  await withLink(id, async () => {
    const cur = await core.stores.links.get(id)
    if (!cur || !!cur.stop_pending === pending) return
    await core.stores.links.update(id, (l) => { if (pending) l.stop_pending = true; else delete l.stop_pending })
  })
}

/** 延期或撤销收回让链接重新生效：已登记过预览的，把它的托管服务拉起来。 */
async function ensureHostedIfRegistered(core: Core, id: string): Promise<void> {
  const l = await core.stores.links.get(id)
  if (l && l.status === 'active' && (await core.stores.artifacts.list(id)).some((a) => a.kind === 'preview')) await core.hosted.ensure(l)
}

const stopRetries = new Map<string, number>()

/**
 * 已到期或已收回但会话没能停下的链接：每分钟重试停会话，成功后清除标记。
 * 每次失败都由 stopSession 告警会刷屏，重试只在第 5、30 次与之后每 60 次失败时升级告警。
 */
async function retryStop(core: Core, link: LinkRecord): Promise<void> {
  if (await core.stopSession(link, { quiet: true })) {
    stopRetries.delete(link.id)
    await markStopPending(core, link.id, false)
    await core.stores.events.append(link.id, { kind: 'stop_retry_ok', text: '会话已停止' })
    return
  }
  const n = (stopRetries.get(link.id) ?? 0) + 1
  stopRetries.set(link.id, n)
  if (STOP_ESCALATE_AT.includes(n) || (n > 30 && (n - 30) % STOP_ESCALATE_EVERY === 0)) {
    await core.alert('stop_failed', link.id, '会话已重试停止 ' + n + ' 次仍未停下，预览端口可能仍在对外提供服务：' + link.label)
  }
}

/** 可以彻底删除：三种可删状态；或上一次彻底删除中途失败、已转 cleaned 的链接（只能重试删除，不能恢复）。 */
export const canPurge = (l: LinkRecord): boolean => isPurgeable(l.status) || (l.status === 'cleaned' && l.purge_failed === true)

/**
 * 彻底删除一条已结束或准备失败的链接（不可恢复）：停会话、托管服务与宿主动作 → 删工作区并释放端口
 * → 删链接目录（记录、对话、队列、求助、往来文件、用量、事件等全部按链接存放的数据）并从令牌索引移除 → 全局 events.log 留痕。
 * 全程持链接锁：状态在锁内复核，进行中的链接一律 409；会话没能停下 409 且什么都不删。
 * 动手删工作区之后若出错，链接转 cleaned 并标 purge_failed：它已没有完整工作区，不能再被恢复或延期，只能再删一次。
 * allowed 给出时，锁内还要核对链接仍在该状态集合内（批量用，防止名单生成后状态又变了）。
 * 场景数据目录与项目目录里的归档文件不动，全局 events.log 只追加。
 */
export async function purgeLink(core: Core, id: string, allowed?: ReadonlySet<string>): Promise<{ id: string; label: string }> {
  const done = await withLink(id, async () => {
    const cur = await core.stores.links.get(id).catch(() => null) // 编号格式不合法时读不到，按不存在处理
    if (!cur) throw new HttpError(404, 'link not found')
    if (!canPurge(cur) || (allowed && !allowed.has(cur.status))) throw new HttpError(409, '只有已收回、已过期或准备失败的链接可以彻底删除')
    let touched = false
    try {
      if (!(await core.stopSession(cur, { quiet: true }))) throw new HttpError(409, '代理会话没能停下，未删除任何内容；请稍后再试')
      await core.hosted.stop(id)
      core.actions.cancelLink(id)
      touched = true
      await core.workspace.cleanup(cur)
      await core.stores.links.purge(id)
    } catch (e) {
      if (!(e instanceof HttpError)) {
        await core.stores.events.append(id, { kind: 'purge_failed', text: (e instanceof Error ? e.message : String(e)).slice(0, 500) }).catch(() => undefined)
        if (touched) {
          await core.stores.links.update(id, (l) => { l.status = 'cleaned'; l.purge_failed = true }).catch(() =>
            core.stores.events.log({ type: 'purge_failed', link_id: id, label: cur.label, text: '彻底删除中途失败且没能标记状态：工作区已删，链接仍显示可恢复，请再次彻底删除' }).catch(() => undefined))
        }
      }
      throw e
    }
    return { id: cur.id, label: cur.label }
  })
  stopRetries.delete(id); previewAlertAt.delete(id)
  // 数据已删：留痕失败不能把「已删除」报成失败
  try { await core.stores.events.log({ type: 'link_purged', link_id: id, label: done.label, text: '管理员「' + (await core.adminName()) + '」彻底删除了链接，数据已清除' }) } catch { /* 见上 */ }
  core.emit({ type: 'link_updated', link_id: id })
  await refreshSelfTestBanner(core)
  return done
}

/**
 * 按状态批量彻底删除。statuses 只接受 revoked / expired / prepare_failed（其余 422）；
 * ids 给出时只删「状态在集合内且编号在 ids 里」的链接，管理台用它把删除范围钉在管理员刚看过的名单上。
 * 逐条执行，单条失败记入失败清单、不影响其他。
 */
export async function purgeLinks(core: Core, statuses: readonly string[], ids?: readonly string[]): Promise<PurgeResult> {
  if (statuses.length === 0 || !statuses.every(isPurgeable)) throw new ValidationError(['statuses 只能是 ' + PURGEABLE_STATUSES.join('、') + ' 中的一种或几种'])
  const want = new Set<string>(statuses)
  const only = ids ? new Set(ids) : null
  const out: PurgeResult = { deleted: [], failed: [] }
  const targets = (await core.stores.links.list()).filter((l) => want.has(l.status) && (!only || only.has(l.id)))
  for (const l of targets.sort((a, b) => a.id.localeCompare(b.id))) {
    try { out.deleted.push(await purgeLink(core, l.id, want)) } catch (e) {
      out.failed.push({ id: l.id, label: l.label, reason: e instanceof Error ? e.message : String(e) })
    }
  }
  return out
}

/** 延期：有效或已过期的链接，从「当前到期时间与现在中较晚者」起算；自创建起累计不得超过 max_total_days。 */
export async function extendLink(core: Core, id: string, days: number): Promise<void> {
  const now = core.clock.now()
  await withLink(id, async () => {
    const cur = await core.stores.links.get(id)
    if (!cur) throw new HttpError(404, 'link not found')
    if (cur.status !== 'active' && cur.status !== 'expired') throw new HttpError(409, '链接已收回或已清理，不能延期')
    const base = Math.max(Date.parse(cur.expires_at), now.getTime())
    const next = base + days * DAY
    const cap = Date.parse(cur.created_at) + core.cfg().limits.max_total_days * DAY
    if (next > cap) throw new HttpError(409, '累计有效期超过上限 ' + core.cfg().limits.max_total_days + ' 天')
    await core.stores.links.update(id, (l) => {
      l.expires_at = new Date(next).toISOString()
      if (l.status === 'expired') { l.status = 'active'; delete l.ended_at; delete l.ended_reason; delete l.cleanup_at }
    })
    await core.stores.events.append(id, { kind: 'extend', text: days + ' 天' })
    core.emit({ type: 'link_updated', link_id: id })
  })
  await refreshSelfTestBanner(core)
  await ensureHostedIfRegistered(core, id)
  await core.turns.tick(id)
}

/** 撤销收回：仅 revoked 且工作区未清理。有效期已过的恢复成 expired（管理员再延期）。 */
export async function restoreLink(core: Core, id: string): Promise<void> {
  const now = core.clock.now()
  await withLink(id, async () => {
    const cur = await core.stores.links.get(id)
    if (!cur) throw new HttpError(404, 'link not found')
    if (cur.status !== 'revoked') throw new HttpError(409, '只有已收回且未清理的链接可以撤销收回')
    const stillValid = Date.parse(cur.expires_at) > now.getTime()
    await core.stores.links.update(id, (l) => {
      if (stillValid) { l.status = 'active'; delete l.ended_at; delete l.ended_reason; delete l.cleanup_at } else { l.status = 'expired'; l.ended_reason = 'expired' }
    })
    await core.stores.events.append(id, { kind: 'restore', text: stillValid ? 'active' : 'expired' })
    core.emit({ type: 'link_updated', link_id: id })
  })
  await refreshSelfTestBanner(core)
  await ensureHostedIfRegistered(core, id)
  await core.turns.tick(id)
}

/** 保留期满：确认会话已停后清理工作区并释放端口，状态 cleaned；存档、往来文件、求助记录保留。 */
async function cleanupLink(core: Core, link: LinkRecord): Promise<void> {
  await core.hosted.stop(link.id)
  core.actions.cancelLink(link.id)
  if (!(await core.stopSession(link))) { await core.alert('cleanup_failed', link.id, '会话未能停止，工作区与端口保留'); return }
  try {
    await withLink(link.id, async () => {
      const cur = await core.stores.links.get(link.id)
      if (!cur || (cur.status !== 'expired' && cur.status !== 'revoked')) return
      await core.workspace.cleanup(cur)
      await core.stores.links.update(link.id, (l) => { l.status = 'cleaned' })
      await core.stores.events.append(link.id, { kind: 'cleaned', text: 'workspace removed' })
      core.emit({ type: 'link_updated', link_id: link.id })
    })
  } catch (e) {
    await core.alert('cleanup_failed', link.id, '清理工作区失败：' + (e instanceof Error ? e.message : String(e)))
  }
}

/** 一次性的提醒记录：同一链接同一阶段只告警一次（以链接事件为准，重启后仍有效）。 */
async function notifyOnce(core: Core, link: LinkRecord, phase: string, text: string): Promise<void> {
  // 检查与记录在链接锁内完成：定时器与手动触发的两轮检查重叠时，同一阶段也只记一次。
  const first = await withLink(link.id, async () => {
    const seen = (await core.stores.events.read(link.id)).some((e) => e.kind === 'expiring_notified' && e.data?.phase === phase)
    if (seen) return false
    await core.stores.events.append(link.id, { kind: 'expiring_notified', text: phase, data: { phase } })
    return true
  })
  if (first) await core.alert('expiring', link.id, text)
}

/**
 * 到期提醒的提前量：min(24 小时, 总有效期的 25%)。总有效期取创建时间到当前到期时间，延期后随新到期时间重算；
 * 固定 24 小时会让一天有效期的链接创建后立刻告警。
 */
function expiryNoticeMs(l: LinkRecord): number {
  const total = Date.parse(l.expires_at) - Date.parse(l.created_at)
  return Number.isFinite(total) ? Math.min(DAY, total * 0.25) : DAY
}

function formatLeft(ms: number): string {
  const h = Math.ceil(ms / 3_600_000)
  return h > 1 ? '约 ' + h + ' 小时' : '不到 1 小时'
}

/** 兜底定时器的生命周期检查：到期、到期前（min(24 小时, 总有效期 25%)）与保留期末告警、保留期满清理。 */
export async function lifecyclePass(core: Core): Promise<void> {
  const now = core.clock.now().getTime()
  for (const l of await core.stores.links.list()) {
    if (l.status === 'active') {
      const left = Date.parse(l.expires_at) - now
      if (left <= 0) await endLink(core, l.id, 'expired')
      else if (left <= expiryNoticeMs(l)) await notifyOnce(core, l, 'ttl:' + l.expires_at, '链接即将到期（' + formatLeft(left) + '后）：' + l.label)
    } else if ((l.status === 'expired' || l.status === 'revoked') && l.cleanup_at) {
      if (l.stop_pending) await retryStop(core, l)
      const left = Date.parse(l.cleanup_at) - now
      if (left <= 0) await cleanupLink(core, l)
      else if (left <= DAY) await notifyOnce(core, l, 'cleanup:' + l.cleanup_at, '工作区将在 24 小时内清理，需要合回请尽快处理：' + l.label)
    }
  }
}

const previewAlertAt = new Map<string, number>()

/** 已登记预览的复测（间隔 60 秒）；不可达时每链接每小时最多告警一次。 */
export async function previewProbePass(core: Core): Promise<void> {
  const now = core.clock.now().getTime()
  for (const l of await core.stores.links.list()) {
    if (l.status !== 'active') continue
    for (const a of await core.stores.artifacts.list(l.id)) {
      if (a.kind !== 'preview' || a.port === undefined) continue
      if (a.last_probe_at && now - Date.parse(a.last_probe_at) < PROBE_INTERVAL_MS - PROBE_JITTER_MS) continue
      const reachable = await probePreview(a.port)
      await withLink(l.id, () => core.stores.artifacts.update(l.id, a.id, (x) => { x.reachable = reachable; x.last_probe_at = new Date(now).toISOString() }))
      if (reachable !== a.reachable) core.emit({ type: 'link_updated', link_id: l.id })
      if (!reachable) {
        const last = previewAlertAt.get(l.id) ?? -Infinity
        if (now - last >= PREVIEW_ALERT_INTERVAL_MS) {
          previewAlertAt.set(l.id, now)
          await core.alert('preview_unreachable', l.id, '预览当前不可达：' + a.title)
        }
      }
    }
  }
}
