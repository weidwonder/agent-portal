import { readdir } from 'node:fs/promises'
import { join } from 'node:path'

/** 对方可见字符串的扫描范围：这些文件产出或转发对方可见内容，只能引用 src/guard/texts.ts 的固定文字。 */
export const SCANNED = ['src/http/client', 'src/http/router.ts', 'src/guard', 'src/engine/outbound.ts', 'src/engine/ipguard.ts', 'src/core/client.ts']
/** 允许含中文字面量的唯一文件。 */
export const ALLOWED = new Set(['src/guard/texts.ts'])
export const CJK = /[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/

/** 递归列出目录下的 .ts 文件；目录读不了就抛错（扫描范围不能静默变空）。 */
export async function walk(dir: string): Promise<string[]> {
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...await walk(p)); else if (p.endsWith('.ts')) out.push(p)
  }
  return out
}

/** 出现在这些关键字之后的 / 是正则的开头，而不是除号。 */
const REGEX_AFTER = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'new', 'else', 'do', 'instanceof', 'yield', 'await'])
const isIdStart = (c: string): boolean => /[A-Za-z_$]/.test(c)
const isIdPart = (c: string): boolean => /[A-Za-z0-9_$]/.test(c)

/**
 * 去掉注释，取出全部字符串字面量（含模板字符串的静态部分）。
 * 识别正则字面量（里面的引号不算字符串起点）、模板里的 ${} 表达式；字符串、模板或注释没有收尾时抛错。
 */
export function literalsOf(src: string): string[] {
  const lits: string[] = []
  let i = 0

  // 从 i 起扫描代码；untilBrace 为真时在与调用处配对的 } 处返回。
  function code(untilBrace: boolean): void {
    let depth = 0
    let valueBefore = false // 上一个有效记号是值（标识符、数字、字符串、右括号），此时 / 是除号
    while (i < src.length) {
      const c = src[i]; const n = src[i + 1]
      if (/\s/.test(c)) { i++; continue }
      if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
      if (c === '/' && n === '*') {
        const e = src.indexOf('*/', i + 2)
        if (e < 0) throw new Error('块注释没有收尾')
        i = e + 2; continue
      }
      if (c === '/' && !valueBefore) {
        i++; let inClass = false
        for (;;) {
          if (i >= src.length || src[i] === '\n') throw new Error('正则字面量没有收尾')
          const d = src[i]
          if (d === '\\') { i += 2; continue }
          if (d === '[') inClass = true; else if (d === ']') inClass = false
          else if (d === '/' && !inClass) { i++; break }
          i++
        }
        while (i < src.length && isIdPart(src[i])) i++
        valueBefore = true; continue
      }
      if (c === "'" || c === '"') {
        let j = i + 1; let s = ''
        while (j < src.length && src[j] !== c) {
          if (src[j] === '\n') throw new Error('字符串没有收尾')
          if (src[j] === '\\') { s += src[j + 1] ?? ''; j += 2 } else { s += src[j]; j++ }
        }
        if (j >= src.length) throw new Error('字符串没有收尾')
        lits.push(s); i = j + 1; valueBefore = true; continue
      }
      if (c === '`') { template(); valueBefore = true; continue }
      if (c === '{') { depth++; i++; valueBefore = false; continue }
      if (c === '}') {
        if (untilBrace && depth === 0) { i++; return }
        depth--; i++; valueBefore = false; continue
      }
      if (isIdStart(c)) {
        let j = i + 1
        while (j < src.length && isIdPart(src[j])) j++
        valueBefore = !REGEX_AFTER.has(src.slice(i, j)); i = j; continue
      }
      if (/[0-9]/.test(c)) { i++; while (i < src.length && /[0-9A-Za-z_.]/.test(src[i])) i++; valueBefore = true; continue }
      valueBefore = c === ')' || c === ']'
      i++
    }
    if (untilBrace) throw new Error('模板里的 ${ 没有配对的 }')
  }

  function template(): void {
    i++ // 起始反引号
    let s = ''
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') { s += src[i + 1] ?? ''; i += 2; continue }
      if (src[i] === '$' && src[i + 1] === '{') { lits.push(s); s = ''; i += 2; code(true); continue }
      s += src[i]; i++
    }
    if (i >= src.length) throw new Error('模板字符串没有收尾')
    lits.push(s); i++
  }

  code(false)
  return lits
}

/** 一份源码里含中文的字面量（rel 用于报告）。 */
export function cjkLiterals(rel: string, text: string): string[] {
  return literalsOf(text).filter((l) => CJK.test(l)).map((l) => rel + ': ' + l)
}
