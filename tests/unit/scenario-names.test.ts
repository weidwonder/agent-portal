import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { literalsOf, walk } from '../helpers/textScan.js'

// AC-042 / AC-046：核心源码不含场景名与对批注的判断（字符串字面量里不出现；注释与样式令牌不算判断）。
const root = join(import.meta.dirname, '..', '..')

async function files(dir: string, ext: RegExp): Promise<string[]> {
  const { readdir } = await import('node:fs/promises')
  const out: string[] = []
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...await files(p, ext)); else if (ext.test(e.name)) out.push(p)
  }
  return out
}

test('src、agent-cli、web 的字符串字面量里没有场景名与批注判断', async () => {
  const targets = [...await walk(join(root, 'src')), ...await files(join(root, 'agent-cli'), /\.mjs$/), ...await files(join(root, 'web'), /\.mjs$/)]
  const hits: string[] = []
  for (const f of targets) {
    for (const lit of literalsOf(await readFile(f, 'utf8'))) {
      if (/\bprd\b/i.test(lit) || lit.includes('批注')) hits.push(f.slice(root.length + 1) + ': ' + lit.slice(0, 60))
    }
  }
  assert.deepEqual(hits, [])
})
