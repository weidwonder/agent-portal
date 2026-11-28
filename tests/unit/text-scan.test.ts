import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { T, renderT04 } from '../../src/guard/texts.js'
import { ALLOWED, CJK, SCANNED, literalsOf, walk } from '../helpers/textScan.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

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

test('字面量提取：忽略注释，抓到三种引号', () => {
  assert.deepEqual(literalsOf("// 注释 '甲'\nconst a = '乙' + \"丙\" + `丁`; /* '戊' */"), ['乙', '丙', '丁'])
})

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
