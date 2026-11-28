import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { makeTmp } from '../helpers/tmpData.js'
import { serveStatic } from '../../src/http/static.js'

async function setup() {
  const tmp = await makeTmp('static')
  const root = join(tmp.dir, 'web'); await mkdir(join(root, 'sub'), { recursive: true })
  await writeFile(join(root, 'index.html'), '<p>hi</p>'); await writeFile(join(root, 'sub', 'a.js'), '1')
  await writeFile(join(tmp.dir, 'secret.txt'), 's')
  await symlink(join(tmp.dir, 'secret.txt'), join(root, 'link.txt'))
  return { tmp, root }
}

test('正常取文件；空路径与目录落到 index.html', async () => {
  const { tmp, root } = await setup()
  try {
    assert.equal(serveStatic(root, 'sub/a.js')?.path, join(root, 'sub', 'a.js'))
    assert.equal(serveStatic(root, '')?.path, join(root, 'index.html'))
    assert.equal(serveStatic(root, 'sub/')?.path ?? null, null)
    assert.equal(serveStatic(root, 'missing.js'), null)
    assert.equal(serveStatic(root, 'sub'), null)
  } finally { await tmp.cleanup() }
})

test('§4.9 越界一律 null：.. 、编码的 .. 、绝对路径、反斜杠、NUL、坏编码、符号链接逃逸（整体结果，不区分由哪一层拦下）', async () => {
  const { tmp, root } = await setup()
  try {
    for (const p of ['../secret.txt', '%2e%2e/secret.txt', 'sub/../../secret.txt', '/etc/passwd', '..\\secret.txt',
      'a%00.js', '%5c..%5csecret.txt', '%zz', 'link.txt', '%2e%2e%2fsecret.txt']) {
      assert.equal(serveStatic(root, p), null, p)
    }
  } finally { await tmp.cleanup() }
})
