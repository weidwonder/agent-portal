import { BlockList, isIP } from 'node:net'
import { normalizeIp } from './ids.js'

/**
 * IP 名单：元素是单个 IP 或 CIDR（IPv4、IPv6 都可）。用于配置 trusted_proxies。
 * 比对前两边都按 normalizeIp 归一（IPv4-mapped IPv6 当 IPv4）。
 */
export interface IpList { has(ip: string): boolean }

/** 校验一个名单元素；合法返回 null，否则返回原因。 */
export function ipEntryProblem(entry: unknown): string | null {
  if (typeof entry !== 'string' || entry === '') return '必须是非空字符串'
  const [addr, prefix, extra] = entry.split('/')
  if (extra !== undefined) return '不是 IP 或 CIDR'
  const v = isIP(normalizeIp(addr))
  if (v === 0) return '不是 IP 或 CIDR'
  if (prefix === undefined) return null
  const max = v === 4 ? 32 : 128
  if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max) return 'CIDR 前缀长度须是 0–' + max
  return null
}

/** 编译名单；调用方 MUST 先用 ipEntryProblem 校验，非法元素在这里被跳过。 */
export function compileIpList(entries: readonly string[]): IpList {
  const bl = new BlockList()
  let n = 0
  for (const e of entries) {
    if (ipEntryProblem(e) !== null) continue
    const [raw, prefix] = e.split('/')
    const addr = normalizeIp(raw)
    const type = isIP(addr) === 4 ? 'ipv4' : 'ipv6'
    if (prefix === undefined) bl.addAddress(addr, type)
    else bl.addSubnet(addr, Number(prefix), type)
    n++
  }
  return {
    has(ip) {
      if (n === 0) return false
      const a = normalizeIp(ip)
      const v = isIP(a)
      return v !== 0 && bl.check(a, v === 4 ? 'ipv4' : 'ipv6')
    },
  }
}
