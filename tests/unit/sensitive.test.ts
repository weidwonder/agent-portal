import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { matchesSensitive, purge } from '../../src/workspace/sensitive.js'
import { makeSensitiveRepo } from '../helpers/gitFixture.js'
import { makeTmp } from '../helpers/tmpData.js'

const PATTERNS = ['.env*', '.secrets/', '*.pem', '*.key', 'id_rsa*', 'credentials*', '*.p12']
const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)

test('purge：夹具里的敏感文件与目录全部清除，返回相对路径清单', async () => {
  const tmp = await makeTmp('sens')
  try {
    const { path } = await makeSensitiveRepo(join(tmp.dir, 'repo'))
    const removed = await purge(path, PATTERNS)
    assert.deepEqual([...removed].sort(), ['.env', '.secrets', 'a.pem', 'b.p12', 'credentials.json', 'id_rsa_x'])
    for (const r of removed) assert.equal(await exists(join(path, r)), false, r)
    assert.equal(await readFile(join(path, 'README.md'), 'utf8'), '# demo')
    assert.equal(await readFile(join(path, 'docs/a.md'), 'utf8'), 'doc')
  } finally { await tmp.cleanup() }
})

test('purge：不跟随符号链接，链出目录的内容不被碰', async () => {
  const tmp = await makeTmp('sens')
  try {
    const { path, outsideDir } = await makeSensitiveRepo(join(tmp.dir, 'repo'))
    await writeFile(join(outsideDir, 'secret.pem'), 'x')
    await purge(path, PATTERNS)
    assert.equal(await readFile(join(outsideDir, 'keep.txt'), 'utf8'), 'keep')
    assert.equal(await readFile(join(outsideDir, 'secret.pem'), 'utf8'), 'x')
    assert.equal(await readlink(join(path, 'link-out')), outsideDir)
  } finally { await tmp.cleanup() }
})

test('purge：命中模式的符号链接只删链接本身', async () => {
  const tmp = await makeTmp('sens')
  try {
    const { path, outsideDir } = await makeSensitiveRepo(join(tmp.dir, 'repo'))
    await symlink(outsideDir, join(path, 'x.key'))
    const removed = await purge(path, PATTERNS)
    assert.ok(removed.includes('x.key'))
    assert.equal(await readFile(join(outsideDir, 'keep.txt'), 'utf8'), 'keep')
  } finally { await tmp.cleanup() }
})

test('purge：所有层级的同名文件与目录都清，.git 不碰', async () => {
  const tmp = await makeTmp('sens')
  try {
    const root = join(tmp.dir, 'r')
    await mkdir(join(root, 'a/b/.secrets'), { recursive: true })
    await mkdir(join(root, '.git'), { recursive: true })
    await writeFile(join(root, 'a/b/.secrets/k'), 'k')
    await writeFile(join(root, 'a/b/.env.local'), 'k')
    await writeFile(join(root, 'a/ok.txt'), 'k')
    await writeFile(join(root, '.git/id_rsa'), 'k')
    const removed = await purge(root, PATTERNS)
    assert.deepEqual([...removed].sort(), ['a/b/.env.local', 'a/b/.secrets'])
    assert.equal(await exists(join(root, '.git/id_rsa')), true)
    assert.equal(await exists(join(root, 'a/ok.txt')), true)
  } finally { await tmp.cleanup() }
})

test('purge：以斜杠结尾的模式只匹配目录，同名文件保留', async () => {
  const tmp = await makeTmp('sens')
  try {
    const root = join(tmp.dir, 'r')
    await mkdir(root, { recursive: true })
    await writeFile(join(root, '.secrets'), 'file named like dir')
    const removed = await purge(root, ['.secrets/'])
    assert.deepEqual(removed, [])
    assert.equal(await exists(join(root, '.secrets')), true)
  } finally { await tmp.cleanup() }
})

test('purge：含目录层级的模式按相对根的路径匹配（追加排除目录）', async () => {
  const tmp = await makeTmp('sens')
  try {
    const root = join(tmp.dir, 'r')
    await mkdir(join(root, 'internal/keys'), { recursive: true })
    await mkdir(join(root, 'other/internal/keys'), { recursive: true })
    await writeFile(join(root, 'internal/keys/k'), 'k')
    await writeFile(join(root, 'other/internal/keys/k'), 'k')
    const removed = await purge(root, ['internal/keys'])
    assert.deepEqual(removed, ['internal/keys'])
    assert.equal(await exists(join(root, 'other/internal/keys/k')), true)
  } finally { await tmp.cleanup() }
})

test('purge：模式里的正则元字符按字面处理，? 匹配单个字符', async () => {
  const tmp = await makeTmp('sens')
  try {
    const root = join(tmp.dir, 'r')
    await mkdir(root, { recursive: true })
    for (const n of ['a.b', 'axb', 'k1', 'k12']) await writeFile(join(root, n), '')
    const removed = await purge(root, ['a.b', 'k?'])
    assert.deepEqual([...removed].sort(), ['a.b', 'k1'])
  } finally { await tmp.cleanup() }
})

test('matchesSensitive：路径任一层命中即算；目录模式不匹配末段文件', () => {
  assert.equal(matchesSensitive('a/.env', PATTERNS), true)
  assert.equal(matchesSensitive('.secrets/k', PATTERNS), true)
  assert.equal(matchesSensitive('x/.secrets', PATTERNS), false)
  assert.equal(matchesSensitive('docs/a.md', PATTERNS), false)
  assert.equal(matchesSensitive('internal/keys/k', ['internal/keys']), true)
  assert.equal(matchesSensitive('internal/keysx', ['internal/keys']), false)
  assert.equal(matchesSensitive('o/internal/keys/k', ['internal/keys']), false)
})

test('A#11 含 / 的模式里 * 不跨目录分隔', () => {
  assert.equal(matchesSensitive('docs/x.md', ['docs/*.md']), true)
  assert.equal(matchesSensitive('docs/sub/x.md', ['docs/*.md']), false)
  assert.equal(matchesSensitive('a/b/c.pem', ['a/*.pem']), false)
})
