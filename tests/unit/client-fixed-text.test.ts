import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { T } from '../../src/guard/texts.js'
import { ALLOWED, CJK, SCANNED, literalsOf, walk } from '../helpers/textScan.js'

const root = join(import.meta.dirname, '..', '..')

// AC-055：对方可见模块的字符串字面量里的中文只能出自固定文字表。扫描范围与 text-scan.test.ts 共用 SCANNED，
// 这里额外允许「恰好等于某条固定文字」的字面量，用来拦截有人在别处复制了整句。
test('对方可见模块的中文字面量要么不存在，要么恰好是固定文字表里的一条', async () => {
  const allowed = new Set<string>(Object.values(T))
  const files: string[] = []
  for (const s of SCANNED) files.push(...(s.endsWith('.ts') ? [join(root, s)] : await walk(join(root, s))))
  for (const f of files) {
    const rel = relative(root, f)
    if (ALLOWED.has(rel)) continue
    const src = await readFile(f, 'utf8').catch(() => null)
    if (src === null) continue
    for (const lit of literalsOf(src)) {
      if (CJK.test(lit) && !allowed.has(lit)) assert.fail(rel + ' 含非固定中文字面量：' + lit)
      if (allowed.has(lit)) assert.fail(rel + ' 复制了固定文字，应引用 T：' + lit)
    }
  }
})
