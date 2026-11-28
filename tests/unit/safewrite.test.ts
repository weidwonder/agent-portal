import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createNewFileInside } from '../../src/util/safewrite.js'
import { makeTmp } from '../helpers/tmpData.js'

const body = (text: string) => (fh: { writeFile(s: string): Promise<void> }) => fh.writeFile(text)

test('F2/F18 目的名是代理预置的符号链接：不跟随不覆盖，换下一个名字', async () => {
  const tmp = await makeTmp('sw')
  try {
    const root = join(tmp.dir, 'ws'); const inbox = join(root, 'inbox')
    await mkdir(inbox, { recursive: true })
    const victim = join(tmp.dir, 'victim.txt'); await writeFile(victim, 'ORIGINAL')
    await symlink(victim, join(inbox, '0001-x.txt'))
    const p = await createNewFileInside(inbox, root, (n) => String(n).padStart(4, '0') + '-x.txt', body('CLIENT'))
    assert.equal(p, join(inbox, '0002-x.txt'))
    assert.equal(await readFile(victim, 'utf8'), 'ORIGINAL')
    assert.equal(await readFile(p, 'utf8'), 'CLIENT')
  } finally { await tmp.cleanup() }
})

test('F2/F18 目录被换成指向工作区外的符号链接：拒绝，外部目录没有新文件', async () => {
  const tmp = await makeTmp('sw')
  try {
    const root = join(tmp.dir, 'ws'); await mkdir(root, { recursive: true })
    const outside = join(tmp.dir, 'outside'); await mkdir(outside)
    await symlink(outside, join(root, 'inbox'))
    await assert.rejects(createNewFileInside(join(root, 'inbox'), root, () => 'a.txt', body('X')), /real directory/)
    assert.deepEqual(await readdir(outside), [])
  } finally { await tmp.cleanup() }
})

test('目录不存在时在 root 内创建', async () => {
  const tmp = await makeTmp('sw')
  try {
    const root = join(tmp.dir, 'ws'); await mkdir(root, { recursive: true })
    const p = await createNewFileInside(join(root, 'inbox'), root, () => 'a.txt', body('X'))
    assert.equal(await readFile(p, 'utf8'), 'X')
  } finally { await tmp.cleanup() }
})
