import type { TurnSnapshot } from '../types/runner.js'

/** `dwc quota` 一个席位的读数；null 表示未知或不适用。 */
export interface SeatQuota {
  seat: string
  status: string // 'normal' 之外（如「建议切换」）的席位不参与选座
  five_hour_remaining_pct: number | null
  five_hour_resets_at: string | null
  week_remaining_pct: number | null
  week_resets_at: string | null
  note: string
}

export interface RunOutput { name: string; log?: string; confined?: boolean; guarded?: boolean }
export type Ack = { ok: true } | { ok: false; error: string; detail?: string }

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const brief = (raw: string): string => raw.trim().slice(0, 200)

/** 取输出里的 JSON 对象：整段能解析就用整段，否则取最后一行能解析的对象行（dwc 偶尔在 JSON 前后带说明行）。 */
function jsonObject(raw: string): Obj | null {
  const whole = tryParse(raw.trim())
  if (whole) return whole
  const lines = raw.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim()
    if (l.startsWith('{')) { const o = tryParse(l); if (o) return o }
  }
  return null
}
function tryParse(s: string): Obj | null {
  try { const v = JSON.parse(s); return isObj(v) ? v : null } catch { return null }
}
const str = (v: unknown): string | undefined => typeof v === 'string' ? v : undefined
const pct = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null

/**
 * 解析 `<前缀> result <name>` 的固定字段 JSON。
 * 在跑只有 ok/status/name/detail，没有轮次与回复，round 记 0（运行器自己保证对外 round 不回退）。
 * done 带出 ended_at（秒，可缺省）。会话名不在登记里（unknown_name）与已被 stop 的会话都是 gone；状态词不认识时抛错，不猜。
 */
export function parseResult(raw: string): TurnSnapshot {
  const o = jsonObject(raw)
  if (!o) throw new Error('dwc result: 输出不是 JSON：' + brief(raw))
  if (o.ok === false) {
    if (o.error === 'unknown_name') return { state: 'gone', round: 0, reply: null }
    throw new Error('dwc result: ' + String(o.error ?? 'error') + (str(o.detail) ? ' ' + str(o.detail) : ''))
  }
  const round = typeof o.round === 'number' ? o.round : 0
  const log = str(o.log)
  const endedAt = typeof o.ended_at === 'number' && Number.isFinite(o.ended_at) ? o.ended_at : undefined
  const withLog = (s: TurnSnapshot): TurnSnapshot => log ? { ...s, log_path: log } : s
  switch (o.status) {
    case 'running': return { state: 'running', round: 0, reply: null, ...(str(o.detail) ? { detail: str(o.detail) } : {}) }
    case 'done': return withLog({ state: 'idle', round, reply: str(o.result) ?? '', ...(endedAt === undefined ? {} : { ended_at: endedAt }) })
    case 'failed':
    case 'failed_to_start': return withLog({ state: 'failed', round, reply: null, detail: str(o.error_summary) || String(o.status) })
    case 'stopped': return withLog({ state: 'gone', round, reply: null })
    default: throw new Error('dwc result: 未知状态 ' + String(o.status))
  }
}

/** 解析 `dwc quota`：{ ok, seats: [...] }。 */
export function parseQuota(raw: string): SeatQuota[] {
  const o = jsonObject(raw)
  if (!o || o.ok === false || !Array.isArray(o.seats)) throw new Error('dwc quota: 输出不可解析：' + brief(raw))
  return o.seats.filter(isObj).map((s) => ({
    seat: String(s.seat),
    status: str(s.status) ?? 'normal',
    five_hour_remaining_pct: pct(s.five_hour_remaining_pct),
    five_hour_resets_at: str(s.five_hour_resets_at) ?? null,
    week_remaining_pct: pct(s.week_remaining_pct ?? (s.long_window_kind === 'week' ? s.long_window_remaining_pct : null)),
    week_resets_at: str(s.week_resets_at ?? (s.long_window_kind === 'week' ? s.long_window_resets_at : null)) ?? null,
    note: str(s.note) ?? '',
  }))
}

/** 解析 `run` 的一行 JSON；confined / guarded 缺失保持 undefined，由调用方决定是否 fail-closed。 */
export function parseRunOutput(raw: string): RunOutput {
  const o = jsonObject(raw)
  if (!o) throw new Error('dwc run: 输出不是 JSON：' + brief(raw))
  if (o.ok === false) throw new Error('dwc run: ' + String(o.error ?? 'error') + (str(o.detail) ? ' ' + str(o.detail) : ''))
  const name = str(o.name)
  if (!name) throw new Error('dwc run: 输出缺 name：' + brief(raw))
  return {
    name, ...(str(o.log) ? { log: str(o.log) } : {}),
    confined: typeof o.confined === 'boolean' ? o.confined : undefined,
    guarded: typeof o.guarded === 'boolean' ? o.guarded : undefined,
  }
}

/** 解析 send / stop 的回执；不是 JSON 按失败算（unparseable）。 */
export function parseAck(raw: string): Ack {
  const o = jsonObject(raw)
  if (!o) return { ok: false, error: 'unparseable', detail: brief(raw) }
  if (o.ok === false) return { ok: false, error: String(o.error ?? 'error'), ...(str(o.detail) ? { detail: str(o.detail) } : {}) }
  return { ok: true }
}
