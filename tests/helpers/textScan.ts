import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

/** 对方可见字符串的扫描范围：这些文件产出或转发对方可见内容，只能引用 src/guard/texts.ts 的固定文字。 */
export const SCANNED = ['src/http/client', 'src/http/router.ts', 'src/guard', 'src/engine/outbound.ts', 'src/engine/ipguard.ts', 'src/core/client.ts']
/** 允许含中文字面量的唯一文件。 */
export const ALLOWED = new Set(['src/guard/texts.ts'])
export const CJK = /[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/

export async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...await walk(p)); else if (p.endsWith('.ts')) out.push(p)
  }
  return out
}

/** 去掉注释，取出全部字符串字面量（含模板字符串的静态部分）。 */
export function literalsOf(src: string): string[] {
  const lits: string[] = []
  let i = 0
  while (i < src.length) {
    const c = src[i]; const n = src[i + 1]
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (c === '/' && n === '*') { i = src.indexOf('*/', i + 2); i = i < 0 ? src.length : i + 2; continue }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1; let s = ''
      while (j < src.length && src[j] !== c) { if (src[j] === '\\') { s += src[j + 1] ?? ''; j += 2 } else { s += src[j]; j++ } }
      lits.push(s); i = j + 1; continue
    }
    i++
  }
  return lits
}
