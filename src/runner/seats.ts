import type { SeatQuota } from './dwc-parse.js'

const FIVE_HOUR_MIN = 80 // 严格大于
const WEEK_MIN = 8 // 严格大于

/** 周重置时间的排序键：未知或无效排最后。 */
function resetKey(s: SeatQuota): number {
  const t = s.week_resets_at ? Date.parse(s.week_resets_at) : NaN
  return Number.isFinite(t) ? t : Infinity
}
const byName = (a: SeatQuota, b: SeatQuota): number => a.seat < b.seat ? -1 : a.seat > b.seat ? 1 : 0

/**
 * 选座（设计 §3.3）。场景固定席位直接用，不看额度与席位列表。
 * 否则在 seats 里排除状态非 normal（建议切换、不可用）与额度输出里没有的席位；
 * 5 小时剩余 >80% 且周剩余 >8% 的组成优先池，池内周重置早者优先、平局字典序；池为空按 5 小时剩余从多到少、
 * 平局字典序，读数未知排最后，周读数未知的席位只参与这一步。
 * quota 为 null 或空（读不到）：取 seats 第一个，reason 以「额度读不到」开头，调用方据此告警。
 * 选不出（无席位、或全部被排除）返回 null，调用方按 no_seat 处理。
 */
export function selectSeat(fixed: string | undefined, seats: string[], quota: SeatQuota[] | null): { seat: string; reason: string } | null {
  if (fixed) return { seat: fixed, reason: '场景固定席位 ' + fixed }
  if (seats.length === 0) return null
  if (!quota || quota.length === 0) return { seat: seats[0], reason: '额度读不到，按座位列表顺序取第一个 ' + seats[0] }
  const known = new Map(quota.map((q) => [q.seat, q]))
  const usable = seats.map((s) => known.get(s)).filter((q): q is SeatQuota => !!q && q.status === 'normal')
  if (usable.length === 0) return null
  const pool = usable.filter((q) => (q.five_hour_remaining_pct ?? -1) > FIVE_HOUR_MIN && (q.week_remaining_pct ?? -1) > WEEK_MIN)
  if (pool.length > 0) {
    const pick = [...pool].sort((a, b) => resetKey(a) - resetKey(b) || byName(a, b))[0]
    return { seat: pick.seat, reason: '优先池内周重置最早：' + pick.seat }
  }
  const pick = [...usable].sort((a, b) => (b.five_hour_remaining_pct ?? -1) - (a.five_hour_remaining_pct ?? -1) || byName(a, b))[0]
  return { seat: pick.seat, reason: '优先池为空，取 5 小时剩余最多：' + pick.seat }
}
