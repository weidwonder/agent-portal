import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { FIXED } from '../../src/http/client/routes.js'

// AC-055：客户端可见字符串字面量里的中文只能出自 §3.6 的固定文字表。
test('src/http/client 与 router 的字符串字面量不含固定文字表之外的中文', async () => {
  const dir = join(import.meta.dirname, '..', '..', 'src', 'http')
  const files = [join(dir, 'router.ts'), ...(await readdir(join(dir, 'client'))).map((n) => join(dir, 'client', n))]
  const allowed = new Set<string>(Object.values(FIXED))
  for (const f of files) {
    const src = (await readFile(f, 'utf8')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '')
    for (const m of src.matchAll(/(['"`])((?:\\.|(?!\1).)*)\1/g)) {
      if (/[\u4e00-\u9fff]/.test(m[2]) && !allowed.has(m[2])) assert.fail(f + ' 含非固定中文字面量：' + m[2])
    }
  }
})
test('固定文字与 §3.6 一致', () => {
  assert.equal(FIXED.T01, '准备中，请稍后再试')
  assert.equal(FIXED.T02, '这个链接已绑定到另一台电脑')
  assert.equal(FIXED.T03, '这个链接已失效，如需继续请联系邀请你的人')
  assert.equal(FIXED.T10, '请求过于频繁，请稍后再试')
  assert.equal(FIXED.T11, '这个链接不可用')
})
