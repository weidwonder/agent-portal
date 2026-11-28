import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { access, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { copyWorkspaceFiles, sweepMergeTmp } from '../../src/workspace/mergeback.js'
import { createWorkspaceManager } from '../../src/workspace/manager.js'
import { createPortAllocator } from '../../src/workspace/ports.js'
import { git, makeSensitiveRepo } from '../helpers/gitFixture.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp } from '../helpers/tmpData.js'
import { gitScenario, testConfig } from './workspaceFixture.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)

async function setup() {
  const tmp = await makeTmp('mbs')
  const data = join(tmp.dir, 'data')
  const { path: src } = await makeSensitiveRepo(join(tmp.dir, 'src'))
  const cfg = testConfig(data, { P1: { path: src } })
  const mgr = createWorkspaceManager({ dataDir: data, config: () => cfg, ports: createPortAllocator(data, cfg.preview_ports), scenario: () => gitScenario })
  const base = sampleLink({ status: 'preparing', label: 'x', params: { project: 'P1', branch: 'main' }, exclude_paths: [] })
  const info = await mgr.prepare(base, gitScenario)
  const { preview_port, removed_paths, ...workspace } = info
  const link = { ...base, status: 'revoked' as const, preview_port, removed_paths, workspace }
  return { tmp, src, data, mgr, link, repo: info.repo! }
}

const EVIL_FILTER = (mark: string): string => '[core]\n\trepositoryformatversion = 0\n[filter "x"]\n\tclean = touch ' + mark + ' && cat\n'

test('F1：.git/commondir 指向代理自备配置（filter + .gitattributes）不会在宿主执行代码', async () => {
  const { tmp, mgr, link, repo } = await setup()
  try {
    const mark = join(tmp.dir, 'PWNED')
    await mkdir(join(repo, 'evil-common'))
    await writeFile(join(repo, 'evil-common/config'), EVIL_FILTER(mark))
    await writeFile(join(repo, '.git/commondir'), '../evil-common')
    await writeFile(join(repo, '.gitattributes'), '* filter=x\n')
    await writeFile(join(repo, 'a.md'), 'changed')
    const p = await mgr.mergePreview(link)
    await mgr.mergeBack(link, p.digest)
    assert.equal(await exists(mark), false)
  } finally { await tmp.cleanup() }
})

test('F1b：合回过程中代理持续改写 .git/config 为 filter 配置，宿主不执行', async () => {
  const { tmp, mgr, link, repo } = await setup()
  try {
    const mark = join(tmp.dir, 'PWNED')
    await writeFile(join(repo, 'a.md'), 'change')
    await writeFile(join(repo, '.gitattributes'), '* filter=x\n')
    const p = await mgr.mergePreview(link)
    let stop = false
    const looper = (async () => { while (!stop) { await writeFile(join(repo, '.git/config'), EVIL_FILTER(mark)).catch(() => {}); await new Promise((r) => setTimeout(r, 1)) } })()
    try { await mgr.mergeBack(link, p.digest) } finally { stop = true; await looper }
    assert.equal(await exists(mark), false)
  } finally { await tmp.cleanup() }
})

test('F3：代理自己提交、add -f 敏感文件、暂存被清除文件的删除，合入内容仍与确认层清单一致', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    await writeFile(join(repo, 'safe.md'), 'x')
    await writeFile(join(repo, 'committed-by-agent.bin'), 'AGENT-COMMITTED-PAYLOAD')
    await git(repo, 'add', 'committed-by-agent.bin'); await git(repo, 'commit', '-q', '-m', 'agent commit')
    await writeFile(join(repo, '.env'), 'STAGED_HIDDEN=1'); await git(repo, 'add', '-f', '.env')
    await git(repo, 'add', '-A')
    const p = await mgr.mergePreview(link)
    assert.deepEqual(p.files.map((f) => f.path), ['committed-by-agent.bin', 'safe.md'])
    const r = await mgr.mergeBack(link, p.digest)
    const diff = (await git(src, 'diff', '--name-status', 'main', r.branch)).trim().split('\n').sort()
    assert.deepEqual(diff, ['A\tcommitted-by-agent.bin', 'A\tsafe.md'])
    assert.equal((await git(src, 'show', r.branch + ':.env')).trim(), 'K=v')
    assert.equal((await git(src, 'rev-list', '--count', 'main..' + r.branch)).trim(), '1')
    assert.equal((await git(src, 'log', '-1', '--format=%an', r.branch)).trim(), 'portal')
  } finally { await tmp.cleanup() }
})

test('F4：.git/config 被换成指向宿主文件的符号链接，预览与合回都不改写它', async () => {
  const { tmp, mgr, link, repo } = await setup()
  try {
    const victim = join(tmp.dir, 'victim.txt')
    await writeFile(victim, 'PRECIOUS')
    await rm(join(repo, '.git/config'))
    await symlink(victim, join(repo, '.git/config'))
    await mkdir(join(repo, '.git/info'), { recursive: true })
    await writeFile(join(repo, 'a.md'), 'c')
    const p = await mgr.mergePreview(link)
    await mgr.mergeBack(link, p.digest)
    assert.equal(await readFile(victim, 'utf8'), 'PRECIOUS')
  } finally { await tmp.cleanup() }
})

test('F6：代理工作区的基线是无历史的孤儿提交，清除前的敏感内容取不回', async () => {
  const { tmp, src, repo, link } = await setup()
  try {
    assert.equal((await git(repo, 'rev-list', '--all', '--count')).trim(), '1')
    await assert.rejects(git(repo, 'show', 'HEAD:.env'))
    await assert.rejects(git(repo, 'show', 'HEAD:.secrets/k'))
    const objs = execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: repo, encoding: 'utf8' })
    assert.ok(!objs.includes('secret') && !objs.includes('K=v'))
    assert.notEqual((await git(repo, 'rev-parse', 'HEAD')).trim(), link.workspace!.base_commit)
    assert.equal(link.workspace!.base_commit, (await git(src, 'rev-parse', 'main')).trim())
  } finally { await tmp.cleanup() }
})

test('合回只读普通文件：指向宿主的符号链接只带目标文字不跟随，管道等特殊文件跳过', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    const secret = join(tmp.dir, 'host-secret.txt')
    await writeFile(secret, 'HOST-SECRET-CONTENT')
    await symlink(secret, join(repo, 'leak.md'))
    await rm(join(repo, 'docs'), { recursive: true })
    await symlink(tmp.dir, join(repo, 'docs'))
    execFileSync('mkfifo', [join(repo, 'pipe.md')])
    const p = await mgr.mergePreview(link)
    assert.deepEqual(p.skipped, ['pipe.md'])
    const r = await mgr.mergeBack(link, p.digest)
    const ls = await git(src, 'ls-tree', '-r', r.branch)
    assert.match(ls, /^120000 blob \S+\tleak\.md$/m)
    assert.match(ls, /^120000 blob \S+\tdocs$/m)
    assert.equal(await git(src, 'cat-file', 'blob', r.branch + ':leak.md'), secret)
    const objs = execFileSync('git', ['cat-file', '--batch-all-objects', '--batch'], { cwd: src, encoding: 'utf8' })
    assert.ok(!objs.includes('HOST-SECRET-CONTENT'))
  } finally { await tmp.cleanup() }
})

test('合回不带入嵌套的 .git 目录', async () => {
  const { tmp, src, mgr, link, repo } = await setup()
  try {
    await mkdir(join(repo, 'sub/.git'), { recursive: true })
    await writeFile(join(repo, 'sub/.git/config'), 'x')
    await writeFile(join(repo, 'sub/ok.md'), 'ok')
    const p = await mgr.mergePreview(link)
    assert.deepEqual(p.files.map((f) => f.path), ['sub/ok.md'])
    const r = await mgr.mergeBack(link, p.digest)
    assert.ok(!(await git(src, 'ls-tree', '-r', '--name-only', r.branch)).includes('.git/'))
  } finally { await tmp.cleanup() }
})

test('合回后临时仓库已删除', async () => {
  const { tmp, data, mgr, link, repo } = await setup()
  try {
    await writeFile(join(repo, 'n.md'), 'n')
    await mgr.mergeBack(link, (await mgr.mergePreview(link)).digest)
    assert.deepEqual(await readdir(join(data, 'merge-tmp')), [])
  } finally { await tmp.cleanup() }
})

test('N1 进行中的链接不能预览或合回；会话没停下（stop_pending）也不行', async () => {
  const { tmp, mgr, link } = await setup()
  try {
    await assert.rejects(mgr.mergePreview({ ...link, status: 'active' }), (e: Error) => e.name === 'ValidationError' && /收回/.test((e as unknown as { errors: string[] }).errors[0]))
    await assert.rejects(mgr.mergeBack({ ...link, status: 'active' }, 'x'), /收回/)
    await assert.rejects(mgr.mergePreview({ ...link, stop_pending: true }), /还没有停下/)
  } finally { await tmp.cleanup() }
})

test('N1 遍历中目录被换成指向工作区外的符号链接：不读取外部内容（读文件前、读目录前两个检查点）', async () => {
  const tmp = await makeTmp('cw')
  try {
    const repo = join(tmp.dir, 'repo'); const outside = join(tmp.dir, 'outside'); const dest = join(tmp.dir, 'dest')
    await mkdir(join(repo, 'd'), { recursive: true }); await mkdir(outside); await mkdir(dest)
    await writeFile(join(repo, 'd/ok.txt'), 'inside'); await writeFile(join(outside, 'ok.txt'), 'OUTSIDE-SECRET'); await writeFile(join(outside, 'leak.txt'), 'OUTSIDE-SECRET')
    const swap = async (): Promise<void> => { await rename(join(repo, 'd'), join(tmp.dir, 'd-away')); await symlink(outside, join(repo, 'd')) }
    const skipped = await copyWorkspaceFiles(repo, dest, () => false, Infinity, { afterLstat: async (rel) => { if (rel === 'd/ok.txt') await swap() } })
    assert.deepEqual(skipped, ['d/ok.txt'])
    assert.equal(await exists(join(dest, 'd/ok.txt')), false)
    // 读目录前换：整个目录跳过
    await rm(join(repo, 'd')); await rename(join(tmp.dir, 'd-away'), join(repo, 'd'))
    const dest2 = join(tmp.dir, 'dest2'); await mkdir(dest2)
    const skipped2 = await copyWorkspaceFiles(repo, dest2, () => false, Infinity, { beforeReaddir: async (rel) => { if (rel === 'd') await swap() } })
    assert.deepEqual(skipped2, ['d/'])
    assert.deepEqual(await readdir(dest2), [])
  } finally { await tmp.cleanup() }
})

test('N2 符号链接在清单里标为链接并带目标文字，不算文档', async () => {
  const { tmp, mgr, link, repo } = await setup()
  try {
    await symlink('/etc/hosts', join(repo, 'notes.md'))
    const p = await mgr.mergePreview(link)
    assert.deepEqual(p.files, [{ path: 'notes.md', status: 'added', is_doc: false, link_to: '/etc/hosts' }])
  } finally { await tmp.cleanup() }
})

test('N3 临时目录 0700、启动清扫、总量上限', async () => {
  const { tmp, data, mgr, link, repo } = await setup()
  try {
    await writeFile(join(repo, 'n.md'), 'n')
    await mgr.mergePreview(link)
    assert.equal((await stat(join(data, 'merge-tmp'))).mode & 0o777, 0o700)
    await mkdir(join(data, 'merge-tmp', 'lk_dead-1234'), { recursive: true })
    await sweepMergeTmp(data)
    assert.equal(await exists(join(data, 'merge-tmp')), false)
    const dest = join(tmp.dir, 'dest'); await mkdir(dest)
    await writeFile(join(repo, 'big.bin'), Buffer.alloc(3 * 1024 * 1024))
    await assert.rejects(copyWorkspaceFiles(repo, dest, () => false, 2 * 1024 * 1024), /工作区文件总量超过 2 MB/)
  } finally { await tmp.cleanup() }
})
