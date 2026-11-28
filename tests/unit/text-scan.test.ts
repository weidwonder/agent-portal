import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, renderT04 } from '../../src/guard/texts.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CJK = /[\u3400-\u9fff\uff00-\uffef\u3000-\u303f]/

// 对方可见的固定文字只来自 §3.6 的表（AC-055）。
test('AC-055 固定文字表 T01-T12 与 eng-spec §3.6 一致', () => {
  assert.deepEqual({ ...T }, {
    T01: '准备中，请稍后再试',
    T02: '这个链接已绑定到另一台电脑',
    T03: '这个链接已失效，如需继续请联系邀请你的人',
    T05: '还在处理，请再稍等',
    T06: '管理员暂时不在，有答复后我会马上告诉你',
    T07: '稍等，这条回复我需要重新整理一下',
    T08: '现在咨询的人比较多，请稍等片刻',
    T09: '这个链接暂时需要管理员处理，我已通知他，请稍候',
    T10: '请求过于频繁，请稍后再试',
    T11: '这个链接不可用',
    T12: '稍等，我这边处理一下',
  })
  assert.equal(renderT04({ reason: '要改配置', admin_name: '管理员', verb: '确认', matter: '改动范围' }), '稍等，因为要改配置，我在请管理员确认改动范围。')
})

async function walk(dir: string): Promise<string[]> {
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

test('字面量提取：忽略注释，抓到三种引号', () => {
  assert.deepEqual(literalsOf("// 注释 '甲'\nconst a = '乙' + \"丙\" + `丁`; /* '戊' */"), ['乙', '丙', '丁'])
})

// 对方可见字符串只能写在 src/guard/texts.ts；这些文件产出或转发对方可见内容。
const SCANNED = ['src/http/client', 'src/guard', 'src/engine/outbound.ts', 'src/engine/ipguard.ts']
const ALLOWED = new Set(['src/guard/texts.ts'])

test('AC-055 客户端可见模块的字符串字面量里没有中文固定句（只能引用 texts.ts）', async () => {
  const files: string[] = []
  for (const s of SCANNED) {
    const p = join(root, s)
    if (s.endsWith('.ts')) files.push(p); else files.push(...await walk(p))
  }
  const hits: string[] = []
  for (const f of files) {
    const rel = relative(root, f)
    if (ALLOWED.has(rel)) continue
    const text = await readFile(f, 'utf8').catch(() => null)
    if (text === null) continue
    for (const lit of literalsOf(text)) if (CJK.test(lit)) hits.push(rel + ': ' + lit)
  }
  assert.deepEqual(hits, [])
})
