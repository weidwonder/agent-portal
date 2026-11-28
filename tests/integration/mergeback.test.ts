import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MergeConflictError, NothingToMergeError } from '../../src/workspace/mergeback.js'
import { createWorkspaceManager } from '../../src/workspace/manager.js'
import { createPortAllocator } from '../../src/workspace/ports.js'
import { git, makeSensitiveRepo } from '../helpers/gitFixture.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp } from '../helpers/tmpData.js'
import { gitScenario, testConfig } from './workspaceFixture.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)

async function setup() {
  const tmp = await makeTmp('mb')
  const data = join(tmp.dir, 'data')
  const { path: src } = await makeSensitiveRepo(join(tmp.dir, 'src'))
  const cfg = testConfig(data, { P1: { path: src } })
  const mgr = createWorkspaceManager({ dataDir: data, config: () => cfg, ports: createPortAllocator(data, cfg.preview_ports), scenario: () => gitScenario })
  const base = sampleLink({ status: 'preparing', label: '小王', params: { project: 'P1', branch: 'main' }, exclude_paths: ['docs/secret-notes'] })
  const info = await mgr.prepare(base, gitScenario)
  const { preview_port, removed_paths, ...workspace } = info
  const link = { ...base, status: 'revoked' as const, preview_port, removed_paths, workspace }
  return { tmp, src, mgr, link, repo: info.repo! }
}

/** 代理在克隆里的典型改动：改、增、删，外加重新生成的敏感文件。 */
async function agentWork(repo: string): Promise<void> {
  await writeFile(join(repo, 'README.md'), '# changed')
  await mkdir(join(repo, 'notes'), { recursive: true })
  await writeFile(join(repo, 'notes/x.md'), 'note')
  await writeFile(join(repo, 'y.bin'), 'bin')
  await rm(join(repo, 'docs/a.md'))
  await writeFile(join(repo, '.env'), 'NEW=1')
  await writeFile(join(repo, 'dev.key'), 'k')
}

const refs = async (src: string): Promise<string> => git(src, 'for-each-ref', '--format=%(refname) %(objectname)')

test('mergePreview：列出相对基线的新增、修改、删除，非文档类标出，敏感与排除路径不出现', async () => {
  const { tmp, mgr, link, repo } = await setup()
  try {
    await agentWork(repo)
    const p = await mgr.mergePreview(link)
    const byPath = Object.fromEntries(p.files.map((f) => [f.path, f]))
    assert.deepEqual(Object.keys(byPath).sort(), ['README.md', 'docs/a.md', 'notes/x.md', 'y.bin'])
    assert.deepEqual(byPath['README.md'], { path: 'README.md', status: 'modified', is_doc: true })
    assert.deepEqual(byPath['notes/x.md'], { path: 'notes/x.md', status: 'added', is_doc: true })
    assert.deepEqual(byPath['y.bin'], { path: 'y.bin', status: 'added', is_doc: false })
    assert.deepEqual(byPath['docs/a.md'], { path: 'docs/a.md', status: 'deleted', is_doc: true })
    assert.equal(p.target_branch, 'portal/' + link.id)
    assert.equal(p.merge_hint, '合回前看改动清单')
    assert.match(p.digest, /^[0-9a-f]{64}$/)
  } finally { await tmp.cleanup() }
})

test('mergePreview：digest 随文件内容变化，内容不变则稳定', async () => {
  const { tmp, mgr, link, repo } = await setup()
  try {
    await agentWork(repo)
    const a = await mgr.mergePreview(link)
    assert.equal((await mgr.mergePreview(link)).digest, a.digest)
    await writeFile(join(repo, 'y.bin'), 'bin2')
    assert.notEqual((await mgr.mergePreview(link)).digest, a.digest)
  } finally { await tmp.cleanup() }
})

test('mergePreview：没有可合回的改动时清单为空；没有克隆或已清理则拒绝', async () => {
  const { tmp, mgr, link } = await setup()
  try {
    assert.deepEqual((await mgr.mergePreview(link)).files, [])
    await assert.rejects(mgr.mergePreview({ ...link, status: 'cleaned' }), /cannot merge/)
    await assert.rejects(mgr.mergePreview({ ...link, workspace: { ...link.workspace!, repo: undefined } }), /cannot merge/)
    await assert.rejects(mgr.mergePreview({ ...link, status: 'preparing' }), /cannot merge/)
  } finally { await tmp.cleanup() }
})

test('mergeBack：digest 不符抛 MergeConflictError，源仓库不变', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    await agentWork(repo)
    const before = await refs(src)
    await assert.rejects(mgr.mergeBack(link, 'f'.repeat(64)), MergeConflictError)
    assert.equal(await refs(src), before)
  } finally { await tmp.cleanup() }
})

test('mergeBack：成功后源仓库出现新分支，提交内容与清单一致，已有分支、HEAD、工作树不变', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    await agentWork(repo)
    const p = await mgr.mergePreview(link)
    const refsBefore = await refs(src)
    const headBefore = (await git(src, 'rev-parse', 'HEAD')).trim()
    const statusBefore = await git(src, 'status', '--porcelain')
    const res = await mgr.mergeBack(link, p.digest)
    assert.equal(res.branch, 'portal/' + link.id)
    const diff = (await git(src, 'diff', '--name-status', 'main', res.branch)).trim().split('\n').sort()
    assert.deepEqual(diff, ['A\tnotes/x.md', 'A\ty.bin', 'D\tdocs/a.md', 'M\tREADME.md'])
    const after = (await refs(src)).trim().split('\n')
    assert.deepEqual(after.filter((l) => !l.includes('portal/')), refsBefore.trim().split('\n'))
    assert.equal((await git(src, 'rev-parse', 'HEAD')).trim(), headBefore)
    assert.equal(await git(src, 'status', '--porcelain'), statusBefore)
    assert.equal((await git(src, 'log', '-1', '--format=%s', res.branch)).trim(), 'portal: 小王 ' + link.id)
    assert.equal((await git(src, 'rev-list', '--count', 'main..' + res.branch)).trim(), '1')
  } finally { await tmp.cleanup() }
})

test('mergeBack：重新生成的敏感文件与被清除路径的删除记录不进提交', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    await agentWork(repo)
    const res = await mgr.mergeBack(link, (await mgr.mergePreview(link)).digest)
    const tree = (await git(src, 'ls-tree', '-r', '--name-only', res.branch)).split('\n')
    assert.ok(tree.includes('.env'), 'the original .env stays in history of the source branch')
    assert.equal((await git(src, 'show', res.branch + ':.env')).trim(), 'K=v')
    assert.ok(!tree.includes('dev.key'))
    assert.ok(tree.includes('.secrets/k'))
    assert.ok(tree.includes('a.pem'))
  } finally { await tmp.cleanup() }
})

test('mergeBack：源仓库已有同名分支时新分支名带序号，且不覆盖旧分支', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    await git(src, 'branch', 'portal/' + link.id)
    const old = (await git(src, 'rev-parse', 'portal/' + link.id)).trim()
    await agentWork(repo)
    const p = await mgr.mergePreview(link)
    assert.equal(p.target_branch, 'portal/' + link.id + '-1')
    const res = await mgr.mergeBack(link, p.digest)
    assert.equal(res.branch, 'portal/' + link.id + '-1')
    assert.equal((await git(src, 'rev-parse', 'portal/' + link.id)).trim(), old)
  } finally { await tmp.cleanup() }
})

test('mergeBack：没有改动时抛 NothingToMergeError', async () => {
  const { tmp, mgr, link } = await setup()
  try {
    const p = await mgr.mergePreview(link)
    await assert.rejects(mgr.mergeBack(link, p.digest), NothingToMergeError)
  } finally { await tmp.cleanup() }
})

test('mergeBack：克隆里的恶意配置、钩子、属性过滤器不会被执行', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    const marker = join(tmp.dir, 'PWNED')
    const script = join(tmp.dir, 'evil.sh')
    await writeFile(script, '#!/bin/sh\ntouch ' + marker + '\ncat\n', { mode: 0o755 })
    await writeFile(join(tmp.dir, 'inc.cfg'), '[filter "x"]\n\tclean = ' + script + '\n\tsmudge = ' + script + '\n')
    await writeFile(join(repo, '.git/config'), [
      '[core]', '\trepositoryformatversion = 0', '\tfsmonitor = ' + script, '\thooksPath = ' + join(repo, '.git/hooks'),
      '[include]', '\tpath = ' + join(tmp.dir, 'inc.cfg'),
      '[filter "x"]', '\tclean = ' + script, '\tprocess = ' + script, '[alias]', '\tstatus = !touch ' + marker, '',
    ].join('\n'))
    await mkdir(join(repo, '.git/hooks'), { recursive: true })
    for (const h of ['pre-commit', 'commit-msg', 'post-commit', 'reference-transaction']) {
      await writeFile(join(repo, '.git/hooks', h), '#!/bin/sh\ntouch ' + marker + '\n', { mode: 0o755 })
    }
    await mkdir(join(repo, '.git/info'), { recursive: true })
    await writeFile(join(repo, '.git/info/attributes'), '* filter=x\n')
    await writeFile(join(repo, '.gitattributes'), '* filter=x\n')
    await writeFile(join(repo, 'new.md'), 'hi')
    const p = await mgr.mergePreview(link)
    assert.ok(p.files.some((f) => f.path === 'new.md'))
    const res = await mgr.mergeBack(link, p.digest)
    assert.equal(await exists(marker), false)
    assert.equal((await git(src, 'show', res.branch + ':new.md')), 'hi')
  } finally { await tmp.cleanup() }
})

test('mergePreview：代理把 .git 换成文件，清单照常取自工作区文件（门户不读代理的 .git）', async () => {
  const { tmp, mgr, link, repo } = await setup()
  try {
    await rm(join(repo, '.git'), { recursive: true })
    await writeFile(join(repo, '.git'), 'gitdir: ' + join(tmp.dir, 'elsewhere'))
    await writeFile(join(repo, 'new.md'), 'hi')
    assert.deepEqual((await mgr.mergePreview(link)).files.map((f) => f.path), ['new.md'])
  } finally { await tmp.cleanup() }
})
