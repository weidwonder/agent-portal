import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import type { PortalConfig } from '../types/config.js'
import { ipEntryProblem } from '../util/iplist.js'

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost'])
const SCRYPT = /^scrypt\$\d+\$\d+\$\d+\$[^$]+\$[^$]+$/

const isPort = (n: unknown): boolean => Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 65535
const isPosInt = (n: unknown): boolean => Number.isInteger(n) && (n as number) > 0
const isDir = (p: string): boolean => { try { return statSync(p).isDirectory() } catch { return false } }
const isStrings = (a: unknown): a is string[] => Array.isArray(a) && a.every((x) => typeof x === 'string' && x !== '')

/** 校验补完默认值、展开路径后的配置；返回全部问题（空数组 = 合法）。 */
export function validateConfig(c: PortalConfig): string[] {
  const e: string[] = []
  try { new URL(c.public_base) } catch { e.push('public_base: 必须是 URL（如 http://192.168.50.20:7300）') }
  for (const k of ['client', 'admin', 'agent'] as const) {
    const l = c.listen[k]
    if (typeof l.host !== 'string' || l.host === '') e.push('listen.' + k + '.host: 必填')
    if (!isPort(l.port)) e.push('listen.' + k + '.port: 必须是 1–65535 的整数')
  }
  for (const k of ['admin', 'agent'] as const) {
    if (!LOOPBACK.has(c.listen[k].host)) e.push('listen.' + k + '.host: 必须是回环地址，实际为 ' + c.listen[k].host)
  }
  try { new URL(c.agent_api_base) } catch { e.push('agent_api_base: 必须是 URL') }
  const pp = c.preview_ports
  if (!isPort(pp.from) || !isPort(pp.to) || pp.from > pp.to) e.push('preview_ports: from/to 必须是 1–65535 且 from ≤ to')
  if (!isStrings(c.inbound.cidrs) || c.inbound.cidrs.length === 0) e.push('inbound.cidrs: 至少一个网段')
  if (!Array.isArray(c.trusted_proxies)) e.push('trusted_proxies: 必须是 IP 或 CIDR 的数组')
  else for (const p of c.trusted_proxies as unknown[]) { const why = ipEntryProblem(p); if (why) e.push('trusted_proxies: ' + JSON.stringify(p) + ' ' + why) }
  if (typeof c.preview_proxy !== 'boolean') e.push('preview_proxy: 必须是 true 或 false')
  if (typeof c.preview_public_base !== 'string') e.push('preview_public_base: 必须是字符串（不填或空串表示同 public_base）')
  else if (c.preview_public_base !== '') {
    let ok = false
    try {
      const u = new URL(c.preview_public_base)
      ok = /^https?:$/.test(u.protocol) && u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password
    } catch { /* 下面报错 */ }
    if (!ok) e.push('preview_public_base: 必须是不带路径、查询串与账号的 http 或 https 地址（如 https://pv.example.com）')
  }
  if (typeof c.admin.password_hash !== 'string' || !SCRYPT.test(c.admin.password_hash)) {
    e.push('admin.password_hash: 必填，格式 scrypt$N$r$p$<salt_b64>$<hash_b64>')
  }
  if (c.runner.default !== 'dwc' && c.runner.default !== 'claude') e.push('runner.default: 只能是 dwc 或 claude')
  if (c.runner.default === 'dwc') {
    if (!isStrings(c.runner.dwc.command) || c.runner.dwc.command.length === 0) e.push('runner.dwc.command: 必须是非空字符串数组')
    if (!isStrings(c.runner.dwc.seats) || c.runner.dwc.seats.length === 0) e.push('runner.dwc.seats: dwc 运行器启用时座位列表不能为空')
  }
  if (c.runner.default === 'claude' && !c.runner.claude.enabled) e.push('runner.default: claude 运行器未启用（runner.claude.enabled）')
  if (typeof c.skills_dir !== 'string' || !isDir(c.skills_dir)) e.push('skills_dir: 必填且目录必须存在（' + String(c.skills_dir) + '）')
  for (const [name, p] of Object.entries(c.projects)) {
    if (typeof p?.path !== 'string' || !isDir(p.path) || !existsSync(join(p.path, '.git'))) {
      e.push('projects.' + name + ': path 必须是已存在的 git 仓库（' + String(p?.path) + '）')
    }
  }
  if (c.link_limits.daily_turns != null && !isPosInt(c.link_limits.daily_turns)) e.push('link_limits.daily_turns: 必须是正整数或 null（不填即不限）')
  for (const k of ['disk_mb', 'file_mb', 'exchange_mb'] as const) {
    if (!isPosInt(c.link_limits[k])) e.push('link_limits.' + k + ': 必须是正整数')
  }
  const lim = c.limits
  if (lim.max_active_turns !== null && !isPosInt(lim.max_active_turns)) e.push('limits.max_active_turns: 必须是正整数或 null')
  for (const k of ['turn_minutes', 'inbox_files', 'max_total_days', 'ask_cli_wait_seconds', 'ask_reminder_minutes', 'ask_escalate_minutes', 'takeover_idle_minutes'] as const) {
    if (!isPosInt(lim[k])) e.push('limits.' + k + ': 必须是正整数')
  }
  for (const k of ['workspace_days', 'ended_list_days', 'done_after_hours'] as const) {
    if (!isPosInt(c.retention[k])) e.push('retention.' + k + ': 必须是正整数')
  }
  if (typeof c.notify?.system !== 'boolean') e.push('notify.system: 必须是 true 或 false')
  if (typeof c.notify?.notifier_path !== 'string' || (c.notify.notifier_path !== '' && !isAbsolute(c.notify.notifier_path))) {
    e.push('notify.notifier_path: 必须是 terminal-notifier 的绝对路径（不填或空串表示自动探测）')
  }
  if (!isStrings(c.sensitive_patterns)) e.push('sensitive_patterns: 必须是字符串数组')
  if (!isStrings(c.doc_extensions)) e.push('doc_extensions: 必须是字符串数组')
  return e
}
