import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createWorkspaceManager, WorkspaceError } from '../../src/workspace/manager.js'
import { createPortAllocator } from '../../src/workspace/ports.js'
import { git, makeGitRepo, makeSensitiveRepo } from '../helpers/gitFixture.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp } from '../helpers/tmpData.js'
import { emptyScenario, gitScenario, testConfig } from './workspaceFixture.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)

async function setup(prefix: string) {
  const tmp = await makeTmp(prefix)
  const data = join(tmp.dir, 'data')
  const { path: src } = await makeSensitiveRepo(join(tmp.dir, 'src'))
  await mkdir(join(src, 'internal'), { recursive: true })
  await writeFile(join(src, 'internal/plan.md'), 'plan')
  await git(src, 'add', '-A'); await git(src, 'commit', '-q', '-m', 'internal')
  const cfg = testConfig(data, { P1: { path: src } })
  const ports = createPortAllocator(data, cfg.preview_ports)
  const mgr = createWorkspaceManager({ dataDir: data, config: () => cfg, ports, scenario: (n) => (n === 'demo' ? gitScenario : n === 'empty' ? emptyScenario : undefined) })
  const link = sampleLink({ status: 'preparing', params: { project: 'P1', branch: 'main' }, exclude_paths: ['internal'] })
  return { tmp, data, src, cfg, ports, mgr, link }
}

test('prepare(git-clone)：独立克隆、无 origin、记录基线、无工作分支、对象库无硬链接', async () => {
  const { tmp, data, src, mgr, link } = await setup('ws')
  try {
    const info = await mgr.prepare(link, gitScenario)
    const root = join(data, 'workspaces', link.id)
    assert.equal(info.root, root)
    assert.equal(info.repo, join(root, 'repo'))
    assert.equal(info.inbox, join(root, 'inbox'))
    assert.equal(info.preview, join(root, 'preview'))
    assert.equal(info.project, 'P1')
    assert.equal(info.base_branch, 'main')
    assert.equal(info.base_commit, (await git(src, 'rev-parse', 'main')).trim())
    assert.equal(info.preview_port, 7310)
    assert.equal((await git(info.repo!, 'remote')).trim(), '')
    assert.equal((await git(info.repo!, 'for-each-ref', '--format=%(refname)', 'refs/heads')).trim(), 'refs/heads/main')
    const files = (await git(info.repo!, 'ls-files')).split('\n')
    assert.ok(files.includes('README.md'))
    const objDir = join(info.repo!, '.git', 'objects')
    let checked = 0
    for (const d of await readdir(objDir)) {
      if (d.length !== 2) continue
      for (const f of await readdir(join(objDir, d))) { assert.equal((await stat(join(objDir, d, f))).nlink, 1); checked++ }
    }
    assert.ok(checked > 0)
  } finally { await tmp.cleanup() }
})

test('prepare(git-clone)：敏感路径与追加排除目录不在工作树，removed_paths 记录齐全，链出目录不被删', async () => {
  const { tmp, mgr, link, src } = await setup('ws')
  try {
    const info = await mgr.prepare(link, gitScenario)
    assert.deepEqual([...info.removed_paths].sort(), ['.env', '.secrets', 'a.pem', 'b.p12', 'credentials.json', 'id_rsa_x', 'internal'])
    for (const r of info.removed_paths) assert.equal(await exists(join(info.repo!, r)), false, r)
    assert.equal(await readFile(join(src + '-outside', 'keep.txt'), 'utf8'), 'keep')
    assert.equal(await readFile(join(info.repo!, 'docs/a.md'), 'utf8'), 'doc')
  } finally { await tmp.cleanup() }
})

test('prepare：.portal/agent.json 权限 0600、含接口地址与端口；inbox 与 preview 已建', async () => {
  const { tmp, mgr, link } = await setup('ws')
  try {
    const info = await mgr.prepare(link, gitScenario)
    const f = join(info.root, '.portal', 'agent.json')
    assert.equal((await stat(f)).mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(f, 'utf8')), {
      api: 'http://127.0.0.1:7302', link_id: link.id, key: link.agent_key, preview_port: 7310,
    })
    assert.equal((await stat(info.inbox)).isDirectory(), true)
    assert.equal((await stat(info.preview)).isDirectory(), true)
  } finally { await tmp.cleanup() }
})

test('prepare(empty-dir)：只建 root、inbox、preview、.portal，无 repo', async () => {
  const { tmp, mgr, link } = await setup('ws')
  try {
    const info = await mgr.prepare({ ...link, scenario: 'empty', params: {} }, emptyScenario)
    assert.equal(info.repo, undefined)
    assert.equal(info.base_commit, undefined)
    assert.deepEqual(info.removed_paths, [])
    assert.deepEqual((await readdir(info.root)).sort(), ['.portal', 'inbox', 'preview'])
  } finally { await tmp.cleanup() }
})

test('prepare 失败回滚：分支不存在时无残留、端口已释放，抛带原因码的错误', async () => {
  const { tmp, data, ports, mgr, link } = await setup('ws')
  try {
    ports.allocate(link.id)
    await assert.rejects(mgr.prepare({ ...link, params: { project: 'P1', branch: 'ghost' } }, gitScenario), (e: unknown) => {
      assert.ok(e instanceof WorkspaceError)
      assert.equal(e.code, 'clone_failed')
      return true
    })
    assert.equal(await exists(join(data, 'workspaces', link.id)), false)
    assert.equal(ports.allocate('lk_other'), 7310)
  } finally { await tmp.cleanup() }
})

test('prepare 失败回滚：项目不在白名单报 project_unknown，同样无残留', async () => {
  const { tmp, data, mgr, link } = await setup('ws')
  try {
    await assert.rejects(mgr.prepare({ ...link, params: { project: 'NOPE', branch: 'main' } }, gitScenario), (e: unknown) => {
      assert.ok(e instanceof WorkspaceError); assert.equal(e.code, 'project_unknown'); return true
    })
    assert.equal(await exists(join(data, 'workspaces', link.id)), false)
  } finally { await tmp.cleanup() }
})

test('prepare：目录已存在且链接不在 preparing 时拒绝且不动现有内容；preparing 时重做', async () => {
  const { tmp, data, mgr, link } = await setup('ws')
  try {
    const root = join(data, 'workspaces', link.id)
    await mkdir(root, { recursive: true })
    await writeFile(join(root, 'mine.txt'), 'keep me')
    await assert.rejects(mgr.prepare({ ...link, status: 'active' }, gitScenario), (e: unknown) => {
      assert.ok(e instanceof WorkspaceError); assert.equal(e.code, 'workspace_exists'); return true
    })
    assert.equal(await readFile(join(root, 'mine.txt'), 'utf8'), 'keep me')
    const info = await mgr.prepare(link, gitScenario)
    assert.equal(await exists(join(root, 'mine.txt')), false)
    assert.equal(await exists(info.repo!), true)
  } finally { await tmp.cleanup() }
})

test('cleanup：删除工作区并释放端口，重复调用无副作用', async () => {
  const { tmp, data, ports, mgr, link } = await setup('ws')
  try {
    const info = await mgr.prepare(link, gitScenario)
    await mgr.cleanup({ ...link, workspace: info })
    assert.equal(await exists(info.root), false)
    assert.equal(ports.allocate('lk_other'), 7310)
    await mgr.cleanup({ ...link, workspace: info })
    await mgr.cleanup(sampleLink({ id: 'lk_99999999' }))
    assert.equal(await exists(join(data, 'workspaces')), true)
  } finally { await tmp.cleanup() }
})

test('prepare：并行准备两个链接得到不同端口', async () => {
  const { tmp, mgr, link } = await setup('ws')
  try {
    const l2 = { ...link, id: 'lk_00000002' }
    const [a, b] = await Promise.all([mgr.prepare(link, gitScenario), mgr.prepare(l2, gitScenario)])
    assert.notEqual(a.preview_port, b.preview_port)
  } finally { await tmp.cleanup() }
})

test('prepare：源仓库用独立仓库夹具也能克隆指定分支', async () => {
  const { tmp, data, mgr, link } = await setup('ws')
  try {
    const other = await makeGitRepo(join(tmp.dir, 'o'), { 'x.txt': '1' })
    await git(other, 'switch', '-q', '-c', 'dev'); await writeFile(join(other, 'y.txt'), '2')
    await git(other, 'add', '-A'); await git(other, 'commit', '-q', '-m', 'dev')
    await git(other, 'switch', '-q', 'main')
    const cfg2 = testConfig(data, { P2: { path: other } })
    const m2 = createWorkspaceManager({ dataDir: data, config: () => cfg2, ports: createPortAllocator(data, cfg2.preview_ports), scenario: () => gitScenario })
    const info = await m2.prepare({ ...link, params: { project: 'P2', branch: 'dev' }, exclude_paths: [] }, gitScenario)
    assert.equal(await readFile(join(info.repo!, 'y.txt'), 'utf8'), '2')
    assert.equal(info.base_branch, 'dev')
  } finally { await tmp.cleanup() }
})
