import { T } from '../guard/texts.js'
import type { LinkRecord } from '../types/link.js'

export interface OutboundContext {
  /** 全部链接的令牌。 */
  allTokens: Set<string>
  /** 配置里的 admin.password_hash 串（口令明文不会出现在代理能读到的任何位置，哈希串是可扫描的替代物）。 */
  adminHash: string
  /** 数据目录、工作区根、源项目路径、本机用户家目录。 */
  privatePaths: string[]
}

export interface OutboundResult { text: string; blocked: boolean; masked: number }

/**
 * 机密比对前的归一：NFKC（全角转半角、兼容字符折叠）、小写，只留字母与数字（空白、零宽字符、各类分隔符、标点全部丢掉）。
 * 机密与待查文字都经它处理，插入空格、分隔符、换行、改大小写、全角书写都绕不过去；代价是少量误拦。
 */
export function normalizeForScan(s: string): string {
  return s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

/** 机密命中的类别，供告警记录（只记类别与长度，不记机密值）。 */
export function secretKinds(link: LinkRecord, text: string, ctx: Pick<OutboundContext, 'allTokens' | 'adminHash'>): string[] {
  const kinds: string[] = []
  const flat = normalizeForScan(text)
  const has = (s: string | undefined): boolean => {
    if (!s) return false
    if (text.includes(s)) return true
    const n = normalizeForScan(s)
    return n !== '' && flat.includes(n)
  }
  let tokenHit = false
  for (const t of ctx.allTokens) if (has(t)) { tokenHit = true; break }
  if (tokenHit) kinds.push('token')
  if (has(link.agent_key)) kinds.push('agent_key')
  if (has(link.envelope_tag)) kinds.push('envelope_tag')
  if (has(ctx.adminHash)) kinds.push('admin_hash')
  return kinds
}

// 路径里的字符：ASCII 字母数字与常见文件名符号。中文名在第一个汉字处截断，截断后的尾部是文件名片段，不含目录。
const PATH_CHAR = /[A-Za-z0-9._~@+%=#,-]/
// 判断「斜杠是否接在更长路径后面」时，= # , 不算路径字符：p=/Users/x 与 a,/Users/x 里的路径要遮蔽。
const BEFORE_PATH = /[A-Za-z0-9._~@+%-]/

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, (c) => '\\' + c)

function maskPaths(text: string, privatePaths: string[]): { text: string; masked: number } {
  const roots = [...new Set(privatePaths.map((p) => p.replace(/\/+$/, '')).filter((p) => p.startsWith('/') && p.length > 1))]
    .sort((a, b) => b.length - a.length)
    // 路径分隔符允许连写（/Users//x 与 /Users/x 是同一目录）。
    .map((r) => ({ re: new RegExp('^' + r.split('/').map(escapeRe).join('/+')) }))
  let out = ''
  let masked = 0
  let i = 0
  while (i < text.length) {
    let rootLen = 0
    if (text[i] === '/' && !(i > 0 && (BEFORE_PATH.test(text[i - 1]!) || text[i - 1] === '/'))) {
      for (const r of roots) {
        const m = r.re.exec(text.slice(i))
        if (m && (i + m[0].length === text.length || !PATH_CHAR.test(text[i + m[0].length]!))) { rootLen = m[0].length; break }
      }
    }
    if (rootLen === 0) { out += text[i]; i++; continue }
    let j = i + rootLen
    while (j < text.length && (PATH_CHAR.test(text[j]!) || text[j] === '/')) j++
    let end = j
    while (end > i + rootLen && /[.,]/.test(text[end - 1]!)) end-- // 句末标点不属于路径
    const full = text.slice(i, end).replace(/\/+$/, '')
    out += '…/' + full.slice(full.lastIndexOf('/') + 1)
    out += text.slice(end, j)
    masked++
    i = j
  }
  return { text: out, masked }
}

/**
 * 对方可见文本出站前的扫描（eng-spec §4.8）。
 * 机密类命中整条替换为 T07（blocked=true）；扫描过程抛错按未通过处理（fail-closed）。
 * 路径类命中把路径遮蔽为 …/<末段> 后照常放行。机密优先于路径。
 */
export function scanOutbound(link: LinkRecord, text: string, ctx: OutboundContext): OutboundResult {
  try {
    if (secretKinds(link, text, ctx).length > 0) return { text: T.T07, blocked: true, masked: 0 }
    const m = maskPaths(text, ctx.privatePaths)
    return { text: m.text, blocked: false, masked: m.masked }
  } catch {
    return { text: T.T07, blocked: true, masked: 0 }
  }
}
