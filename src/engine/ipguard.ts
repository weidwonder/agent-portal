import { networkInterfaces } from 'node:os'
import { A } from '../guard/texts.js'
import type { LinksStore } from '../store/links.js'
import type { LinkRecord, Token } from '../types/link.js'
import type { Clock } from '../util/clock.js'
import { withLink } from '../util/mutex.js'
import { normalizeIp } from '../util/ids.js'

const FAIL_LIMIT = 20          // 不存在的令牌：每个来源 IP 每分钟最多这么多次
const FAIL_WINDOW_MS = 60_000
const ALERT_WINDOW_MS = 10 * 60_000
const IPS_SEEN_MAX = 20

export type ResolveResult = { link: LinkRecord } | { error: 401 | 403 | 410 | 429 | 503 }
export type PreviewResolveResult = { link: LinkRecord } | { error: 403 | 404 | 410 | 429; self_test?: boolean }

export interface IpGuardDeps {
  links: Pick<LinksStore, 'findByToken' | 'findByPreviewKey' | 'update' | 'isPurged'>
  clock: Clock
  /** 管理员告警：落 events.log 与推送由调用方负责。 */
  alert: (code: 'ip_mismatch' | 'new_ip', link: LinkRecord, text: string) => void | Promise<void>
  /** 有效期已过但状态还是 active 的链接：立即转入到期（停会话、取消求助），调用方随后按 410 回复。 */
  expire?: (link: LinkRecord) => void | Promise<void>
  /** 回环与本机网卡地址，自测链接只接受这些来源。 */
  localAddresses?: () => string[]
}

function systemLocalAddresses(): string[] {
  const out = ['127.0.0.1', '::1']
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) out.push(a.address)
  return out
}

/**
 * 客户端请求的令牌解析、IP 锁与限流（eng-spec §4.10）。限流计数与告警去重都在进程内。
 * 同一链接的写入经 withLink 互斥。
 */
export function createIpGuard(deps: IpGuardDeps) {
  const failures = new Map<string, number[]>()   // 来源 IP → 失败时间戳（滑动窗口）
  const alerted = new Map<string, number>()      // 告警键 → 上次告警时间

  const nowMs = (): number => deps.clock.now().getTime()
  const local = (): Set<string> => new Set((deps.localAddresses ?? systemLocalAddresses)().map(normalizeIp))

  /** 记一次失败并返回窗口内的失败次数。 */
  function recordFailure(ip: string): number {
    const t = nowMs()
    const recent = (failures.get(ip) ?? []).filter((x) => t - x < FAIL_WINDOW_MS)
    recent.push(t)
    failures.set(ip, recent)
    if (failures.size > 10_000) for (const [k, v] of failures) if (v.every((x) => t - x >= FAIL_WINDOW_MS)) failures.delete(k)
    return recent.length
  }

  async function alertOnce(key: string, link: LinkRecord, text: string): Promise<void> {
    const t = nowMs()
    const last = alerted.get(key)
    if (last !== undefined && t - last < ALERT_WINDOW_MS) return
    alerted.set(key, t)
    await deps.alert('ip_mismatch', link, text)
  }

  /** 状态之外的共用门禁：已过有效期转到期 410；自测链接来源不是本机 403；IP 锁已锁且来源不符告警并 403。 */
  async function gate(link: LinkRecord, ip: string): Promise<'expired' | 'not_local' | 'ip_lock' | null> {
    if (Date.parse(link.expires_at) <= nowMs()) { await deps.expire?.(link); return 'expired' }
    if (link.self_test && !local().has(ip)) return 'not_local'
    if (link.ip_lock.locked && link.ip_lock.ip !== undefined && normalizeIp(link.ip_lock.ip) !== ip) {
      await alertOnce(link.id + '|' + ip, link, A.ipMismatch(link.label, ip))
      return 'ip_lock'
    }
    return null
  }
  const deniedStatus = (why: 'expired' | 'not_local' | 'ip_lock'): 403 | 410 => (why === 'expired' ? 410 : 403)

  async function resolveClient(token: Token, rawIp: string, entry: boolean): Promise<ResolveResult> {
    const ip = normalizeIp(rawIp)
    const link = await deps.links.findByToken(token)
    if (!link) {
      if (await deps.links.isPurged(token)) return { error: 410 } // 与已收回同文；不计入失败限流
      return { error: recordFailure(ip) > FAIL_LIMIT ? 429 : 401 }
    }
    if (link.status === 'expired' || link.status === 'revoked' || link.status === 'cleaned') return { error: 410 }
    if (link.status === 'preparing' || link.status === 'prepare_failed') return { error: 503 }
    const denied = await gate(link, ip)
    if (denied) return { error: deniedStatus(denied) }
    if (entry || link.client.ips_seen.includes(ip)) return { link }

    // 业务请求来自没见过的 IP：登记，并在已有别的来源且未锁定时通知（不拦截）。
    let first = false
    const updated = await withLink(link.id, () => deps.links.update(link.id, (l) => {
      if (l.client.ips_seen.includes(ip)) return
      first = l.client.ips_seen.length === 0
      l.client.ip ??= ip
      l.client.ips_seen.push(ip)
      while (l.client.ips_seen.length > IPS_SEEN_MAX) l.client.ips_seen.shift()
    }))
    if (!first && !link.ip_lock.locked) await deps.alert('new_ip', updated, A.newIp(link.label, ip))
    return { link: updated }
  }

  /**
   * 预览代理（/pv/<预览密钥>/…）的密钥解析：不存在的密钥与不存在的令牌共用来源 IP 失败计数（404，超限 429）；
   * 链接非 active 410；自测链接来源不是本机、或 IP 锁已锁且来源不符 403（锁不符时告警同业务请求）。
   * 不登记来源 IP、不更新 last_seen：看预览不算对方的业务请求。
   */
  async function resolvePreview(key: string, rawIp: string): Promise<PreviewResolveResult> {
    const ip = normalizeIp(rawIp)
    const link = await deps.links.findByPreviewKey(key)
    if (!link) return { error: recordFailure(ip) > FAIL_LIMIT ? 429 : 404 }
    if (link.status !== 'active') return { error: 410 }
    const denied = await gate(link, ip)
    if (denied) return { error: deniedStatus(denied), ...(denied === 'not_local' ? { self_test: true } : {}) }
    return { link }
  }

  return { resolveClient, resolvePreview }
}
export type IpGuard = ReturnType<typeof createIpGuard>

