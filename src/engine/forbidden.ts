import type { ScenarioManifest } from '../types/scenario.js'

/** 场景出站违禁词规则（scenario.json 的 outbound_forbidden 指向的文件，加载期编译）。 */
export interface ForbiddenRules { terms: string[]; patterns: RegExp[] }

const compiled = new WeakMap<ScenarioManifest, ForbiddenRules>()

/** 加载场景时登记编译结果；场景重载产生新的清单对象，旧结果随之失效。 */
export function setForbiddenRules(m: ScenarioManifest, r: ForbiddenRules): void { compiled.set(m, r) }
export function forbiddenRulesOf(m: ScenarioManifest | undefined): ForbiddenRules | undefined { return m ? compiled.get(m) : undefined }

const isStrList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string' && x !== '')

/** 规则文件的结构：{ patterns?: 正则源码[], terms?: 词[] }，至少一项非空。返回规则与逐条问题。 */
export function compileForbidden(raw: unknown): { rules?: ForbiddenRules; errors: string[] } {
  const errors: string[] = []
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { errors: ['规则文件必须是 JSON 对象'] }
  const o = raw as Record<string, unknown>
  const terms = o.terms ?? []
  const patterns = o.patterns ?? []
  if (!isStrList(terms)) errors.push('terms 必须是非空字符串的数组')
  if (!isStrList(patterns)) errors.push('patterns 必须是非空字符串的数组')
  if (errors.length > 0) return { errors }
  const res: RegExp[] = []
  for (const p of patterns as string[]) {
    try { res.push(new RegExp(p, 'i')) } catch { errors.push('patterns 含无效正则：' + p) }
  }
  if ((terms as string[]).length + res.length === 0) errors.push('terms 与 patterns 不能同时为空')
  if (errors.length > 0) return { errors }
  return { rules: { terms: (terms as string[]).map((t) => norm(t)), patterns: res }, errors }
}

const norm = (s: string): string => s.normalize('NFKC').toLowerCase()
/** 「」里的文字是对方自己的话或被引用的原文，豁免词表（不豁免正则）。 */
const stripQuoted = (s: string): string => s.replace(/「[^」]*」/g, '')

/** 命中的词与正则匹配片段（词表命中写规则里的词）；没有命中返回空数组。 */
export function forbiddenHits(r: ForbiddenRules, text: string): string[] {
  const hits: string[] = []
  const flat = norm(stripQuoted(text))
  for (const t of r.terms) if (t !== '' && flat.includes(t)) hits.push(t)
  for (const re of r.patterns) { const m = re.exec(text); if (m) hits.push(m[0]) }
  return [...new Set(hits)]
}
