import { readFile } from 'node:fs/promises'
import type { PortalConfig } from '../types/config.js'

/**
 * 防火墙端口池自检（FR-044）：池内每个端口对每个网段是否都在锚点文件里有放行条。
 * 放行条认两种写法：pf 规则行（含网段词与 `port` 之后的端口、列表或范围）和 dwc 配置形态 `<端口>@<网段>`；
 * 注释行（# 开头）不算。锚点文件读不到按未装处理，缺口为全部组合。
 * 锚点文件的确切格式以 dwclaude 实现为准（联调确认），这里只做宽松匹配。
 */
export async function checkFirewall(cfg: Pick<PortalConfig, 'preview_ports' | 'inbound'>): Promise<{ ok: boolean; missing: string[] }> {
  const { from, to } = cfg.preview_ports
  const required: { port: number; cidr: string }[] = []
  for (let port = from; port <= to; port++) for (const cidr of cfg.inbound.cidrs) required.push({ port, cidr })

  let text: string | null = null
  try { text = await readFile(cfg.inbound.anchor_file, 'utf8') } catch { text = null }
  const rules = text === null ? [] : text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))

  const missing = required.filter((r) => !rules.some((line) => grants(line, r.port, r.cidr))).map((r) => r.port + '@' + r.cidr)
  return { ok: missing.length === 0, missing }
}

const tokens = (line: string): string[] => line.split(/[\s,{}()]+/).filter(Boolean)

function grants(line: string, port: number, cidr: string): boolean {
  const toks = tokens(line)
  if (toks.includes(port + '@' + cidr)) return true
  if (!toks.includes(cidr)) return false // 整词比对：10.20.0.0/24 不匹配 110.20.0.0/24
  const at = toks.indexOf('port')
  if (at < 0) return false
  return toks.slice(at + 1).some((t) => {
    const range = /^(\d+)[:-](\d+)$/.exec(t)
    if (range) return Number(range[1]) <= port && port <= Number(range[2])
    return t === String(port)
  })
}
