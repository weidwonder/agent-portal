import type { Stores } from '../store/index.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'

/** 场景出站违禁词规则（scenario.json 的 outbound_forbidden 指向的文件，加载期编译）。 */
export interface ForbiddenRules {
  /** 词表：NFKC 与大小写归一后做子串匹配，「」内的文字豁免。 */
  terms: string[]
  /** 正则：对去掉「」内文字后的文本匹配（区分大小写）。 */
  patterns: RegExp[]
  /** 严格正则：对全文匹配，「」内的文字不豁免（占位符之类）。 */
  strictPatterns: RegExp[]
}

const compiled = new WeakMap<ScenarioManifest, ForbiddenRules>()

/** 加载场景时登记编译结果；场景重载产生新的清单对象，旧结果随之失效。 */
export function setForbiddenRules(m: ScenarioManifest, r: ForbiddenRules): void { compiled.set(m, r) }
export function forbiddenRulesOf(m: ScenarioManifest | undefined): ForbiddenRules | undefined { return m ? compiled.get(m) : undefined }

const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '')

/** 规则文件的结构：{ terms?: 词[], patterns?: 正则源码[], strict_patterns?: 正则源码[] }，至少一项非空。返回规则与逐条问题。 */
export function compileForbidden(raw: unknown): { rules?: ForbiddenRules; errors: string[] } {
  const errors: string[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { errors: ['规则文件必须是 JSON 对象'] }
  const o = raw as Record<string, unknown>
  const lists: Record<string, string[]> = {}
  for (const k of ['terms', 'patterns', 'strict_patterns']) {
    const v = o[k] ?? []
    if (!isStrList(v)) errors.push(k + ' 必须是非空字符串的数组'); else lists[k] = v
  }
  if (errors.length > 0) return { errors }
  const compile = (k: string): RegExp[] => lists[k].flatMap((p) => {
    try { return [new RegExp(p)] } catch { errors.push(k + ' 含无效正则：' + p); return [] }
  })
  const patterns = compile('patterns')
  const strictPatterns = compile('strict_patterns')
  if (lists.terms.length + patterns.length + strictPatterns.length === 0 && errors.length === 0) errors.push('terms、patterns、strict_patterns 不能同时为空')
  if (errors.length > 0) return { errors }
  return { rules: { terms: lists.terms.map(norm), patterns, strictPatterns }, errors }
}

const norm = (s: string): string => s.normalize('NFKC').toLowerCase()
/** 「」里的文字是对方自己的话或被引用的原文，豁免词表与普通正则。 */
const stripQuoted = (s: string): string => s.replace(/「[^」]*」/g, '')

/** 正则对原文与 NFKC 归一文本各匹配一次，全角写法不能绕过。 */
function firstMatch(re: RegExp, text: string): string | null {
  const m = re.exec(text) ?? re.exec(text.normalize('NFKC'))
  return m ? m[0] : null
}

/** 命中的词与正则匹配片段（词表命中写规则里的词）；没有命中返回空数组。 */
export function forbiddenHits(r: ForbiddenRules, text: string): string[] {
  const hits: string[] = []
  const open = stripQuoted(text)
  const flat = norm(open)
  for (const t of r.terms) if (t !== '' && flat.includes(t)) hits.push(t)
  for (const re of r.patterns) { const m = firstMatch(re, open); if (m) hits.push(m) }
  for (const re of r.strictPatterns) { const m = firstMatch(re, text); if (m) hits.push(m) }
  return [...new Set(hits)]
}

const ORIGINAL_CHARS = 300

/** 被拦截的原文前 300 字写进该链接的 events.jsonl（管理员可见，不进对方侧），事后能判断是误拦还是真漏。 */
export async function recordForbidden(stores: Pick<Stores, 'events'>, link: LinkRecord, where: string, hits: string[], original: string): Promise<void> {
  await stores.events.append(link.id, {
    kind: 'outbound_forbidden_original', text: where + '：' + hits.slice(0, 5).join('、'),
    data: { where, hits: hits.slice(0, 5), original: Array.from(original).slice(0, ORIGINAL_CHARS).join('') },
  }).catch(() => undefined)
}
