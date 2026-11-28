import type { PortalConfig } from '../../types/config.js'
import type { LinkRecord } from '../../types/link.js'

/**
 * 入口文档的渲染输入：core-text/ 下的两份模板（由 guard/texts 的 CoreTexts 载入）加上按链接取的标题与场景提示。模板占位写法 `{{名}}`：
 * protocol：base、title_line、scenario_hints、expires_date；humanPage：title、prompt、md_url；
 * humanPrompt：url。
 */
export interface EntryTexts {
  protocol: string // client-protocol.md.tpl
  humanPage: string // client-human.html.tpl
  humanPrompt: string // 固定提示词，含 {{url}}
  humanTitle: string
  titleLine: string // 任务标题行
  scenarioHints: string // 场景 client.md 的补充铁律，可为空
}

export interface EntryRequest { accept?: string; secFetchDest?: string; query: Record<string, string> }

/** 人/AI 判据（eng-spec §4.4）：format 参数优先，其次 Accept 含 text/html 或 Sec-Fetch-Dest 为 document。 */
export function isHuman(req: EntryRequest): boolean {
  const f = req.query.format
  if (f === 'html') return true
  if (f === 'md') return false
  return (req.accept ?? '').includes('text/html') || req.secFetchDest === 'document'
}

const fill = (tpl: string, vars: Record<string, string>): string =>
  tpl.replace(/\{\{(\w+)\}\}/g, (m, k: string) => (k in vars ? vars[k] : m))

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\x22/g, '&quot;')

export function linkBase(link: LinkRecord, cfg: PortalConfig): string {
  return cfg.public_base.replace(/\/+$/, '') + '/l/' + link.token
}

/** 渲染入口文档；输出里的地址已展开，不含代理密钥、标签等内部信息。 */
export function renderEntry(link: LinkRecord, kind: 'md' | 'html', texts: EntryTexts, cfg: PortalConfig): string {
  const base = linkBase(link, cfg)
  if (kind === 'md') {
    return fill(texts.protocol, {
      base, title_line: texts.titleLine, scenario_hints: texts.scenarioHints, expires_date: link.expires_at.slice(0, 10),
    })
  }
  const prompt = fill(texts.humanPrompt, { url: base })
  return fill(texts.humanPage, {
    title: escapeHtml(texts.humanTitle), prompt: escapeHtml(prompt), md_url: escapeHtml(base + '?format=md'),
  })
}
