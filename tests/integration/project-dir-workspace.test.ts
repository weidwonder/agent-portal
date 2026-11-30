import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createWorkspaceManager, WorkspaceError } from '../../src/workspace/manager.js'
import { MergeConflictError, NothingToMergeError } from '../../src/workspace/mergeback.js'
import { createPortAllocator } from '../../src/workspace/ports.js'
import { git, makeGitRepo } from '../helpers/gitFixture.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp } from '../helpers/tmpData.js'
import { startAdmin } from './adminHarness.js'
import { HttpError } from '../../src/util/errors.js'
import type { AdminFacade } from '../../src/types/api.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'
import { testConfig } from './workspaceFixture.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)

async function setup(deliverables: string[] = ['docs/**']) {
  const tmp = await makeTmp('pdw')
  const root = join(tmp.dir, 'root'); await mkdir(root)
  const repo = await makeGitRepo(join(root, 'proj'), { 'README.md': '# p' })
  const plain = join(root, 'plain'); await mkdir(join(plain, 'docs'), { recursive: true }); await mkdir(join(plain, 'node_modules/x'), { recursive: true }); await mkdir(join(plain, 'secret-dir'), { recursive: true })
  await writeFile(join(plain, 'README.md'), '# plain'); await writeFile(join(plain, 'docs/a.md'), 'old a')
  await writeFile(join(plain, '.env'), 'S=1'); await writeFile(join(plain, 'node_modules/x/i.js'), 'x'); await writeFile(join(plain, 'secret-dir/s.md'), 's')
  await writeFile(join(plain, 'big.bin'), Buffer.alloc(2 * 1024 * 1024)); await symlink('/etc/hosts', join(plain, 'hosts-link'))
  await makeGitRepo(join(plain, 'sub-git'), { 'x.txt': 'x' }).catch(() => undefined)
  const outside = await makeGitRepo(join(tmp.dir, 'outside'), { 'README.md': '# o' })
  const data = join(tmp.dir, 'data')
  const cfg = { ...testConfig(data, {}), link_limits: { daily_turns: null, disk_mb: 50, file_mb: 1, exchange_mb: 500 } }
  const scenario: ScenarioManifest = {
    name: 'demo', title: 't', summary: 's', card: { description: 'd', artifacts: [], notes: [] },
    params: [{ key: 'project', label: '项目', required: true, type: 'dir', roots: [root], git: 'optional' }, { key: 'branch', label: '分支', required: true, type: 'branch', depends_on: 'project' }],
    workspace: { kind: 'git-clone', project_param: 'project', branch_param: 'branch' }, deliverables, merge_hint: '看清单',
  }
  const mgr = createWorkspaceManager({ dataDir: data, config: () => cfg, ports: createPortAllocator(data, cfg.preview_ports), scenario: () => scenario })
  return { tmp, data, root, repo, plain, outside, mgr, scenario }
}

test('prepare：git 仓库按分支克隆，记录来源与类型', async () => {
  const { tmp, repo, mgr, scenario } = await setup()
  try {
    const info = await mgr.prepare(sampleLink({ status: 'preparing', params: { project: repo, branch: 'main' } }), scenario)
    assert.equal(info.source_kind, 'git')
    assert.equal(info.project, repo)
    assert.equal(info.base_commit, (await git(repo, 'rev-parse', 'main')).trim())
    assert.equal((await git(info.repo!, 'ls-files')).trim(), 'README.md')
  } finally { await tmp.cleanup() }
})

test('prepare：git 目录没给分支失败，不留工作区', async () => {
  const { tmp, data, repo, mgr, scenario } = await setup()
  try {
    const link = sampleLink({ status: 'preparing', params: { project: repo } })
    await assert.rejects(mgr.prepare(link, scenario), (e: unknown) => e instanceof WorkspaceError && e.code === 'clone_failed')
    assert.equal(await exists(join(data, 'workspaces', link.id)), false)
  } finally { await tmp.cleanup() }
})

test('prepare：普通目录复制成工作区；跳过敏感、.git、node_modules、符号链接、超大文件与追加排除，并如实报告', async () => {
  const { tmp, plain, mgr, scenario } = await setup()
  try {
    const link = sampleLink({ status: 'preparing', params: { project: plain }, exclude_paths: ['secret-dir'] })
    const info = await mgr.prepare(link, scenario)
    assert.equal(info.source_kind, 'copy')
    assert.equal(info.base_commit, undefined)
    assert.equal(info.base_branch, undefined)
    const repo = info.repo!
    assert.equal(await readFile(join(repo, 'docs/a.md'), 'utf8'), 'old a')
    for (const gone of ['.env', 'node_modules', 'secret-dir', 'big.bin', 'hosts-link', 'sub-git/.git']) assert.equal(await exists(join(repo, gone)), false, gone)
    assert.equal(await exists(join(repo, 'sub-git/x.txt')), true)
    const rp = info.removed_paths.join('\n')
    for (const must of ['.env', 'node_modules/', 'secret-dir/', 'big.bin（超过单文件上限 1 MB）', 'hosts-link（符号链接）', 'sub-git/.git/']) assert.ok(info.removed_paths.includes(must), must + ' in ' + rp)
  } finally { await tmp.cleanup() }
})

test('prepare：根外路径报 project_unknown；总量超限报 copy_failed；都不留工作区', async () => {
  const { tmp, data, root, outside, mgr, scenario } = await setup()
  try {
    const bad = sampleLink({ status: 'preparing', params: { project: outside, branch: 'main' } })
    await assert.rejects(mgr.prepare(bad, scenario), (e: unknown) => e instanceof WorkspaceError && e.code === 'project_unknown')
    assert.equal(await exists(join(data, 'workspaces', bad.id)), false)
    const cfgSmall = { ...testConfig(data, {}), link_limits: { daily_turns: null, disk_mb: 1, file_mb: 1, exchange_mb: 500 } }
    const big = join(root, 'bigdir'); await mkdir(big); await writeFile(join(big, 'a'), Buffer.alloc(900 * 1024)); await writeFile(join(big, 'b'), Buffer.alloc(900 * 1024))
    const m2 = createWorkspaceManager({ dataDir: data, config: () => cfgSmall, ports: createPortAllocator(data, cfgSmall.preview_ports), scenario: () => scenario })
    const l2 = sampleLink({ status: 'preparing', params: { project: big } })
    await assert.rejects(m2.prepare(l2, scenario), (e: unknown) => e instanceof WorkspaceError && e.code === 'copy_failed')
    assert.equal(await exists(join(data, 'workspaces', l2.id)), false)
  } finally { await tmp.cleanup() }
})

async function copyLink(s: Awaited<ReturnType<typeof setup>>) {
  const base = sampleLink({ status: 'preparing', label: '小王', params: { project: s.plain } })
  const info = await s.mgr.prepare(base, s.scenario)
  const { preview_port, removed_paths, ...workspace } = info
  return { link: { ...base, status: 'revoked' as const, preview_port, removed_paths, workspace }, repo: info.repo! }
}

test('复制来源合回：清单列出新增与修改，范围外只列不复制，确认后只把范围内的复制回原目录', async () => {
  const s = await setup()
  try {
    const { link, repo } = await copyLink(s)
    await writeFile(join(repo, 'docs/a.md'), 'new a'); await writeFile(join(repo, 'docs/new.md'), 'n'); await mkdir(join(repo, 'notes'))
    await writeFile(join(repo, 'notes/x.md'), 'x'); await writeFile(join(repo, 'README.md'), '# changed'); await writeFile(join(repo, '.env'), 'NEW=1')
    const p = await s.mgr.mergePreview(link)
    assert.equal(p.mode, 'copy')
    assert.equal(p.target_dir, s.plain)
    const by = Object.fromEntries(p.files.map((f) => [f.path, f]))
    assert.deepEqual(Object.keys(by).sort(), ['README.md', 'docs/a.md', 'docs/new.md', 'notes/x.md'])
    assert.equal(by['docs/a.md'].status, 'modified'); assert.equal(by['docs/new.md'].status, 'added')
    assert.ok(by['README.md'].out_of_scope && by['notes/x.md'].out_of_scope)
    assert.ok(!by['docs/a.md'].out_of_scope && !by['docs/new.md'].out_of_scope)
    await assert.rejects(s.mgr.mergeBack(link, 'f'.repeat(64)), MergeConflictError)
    const r = await s.mgr.mergeBack(link, p.digest)
    assert.deepEqual(r, { branch: '', copied: 2 })
    assert.equal(await readFile(join(s.plain, 'docs/a.md'), 'utf8'), 'new a')
    assert.equal(await readFile(join(s.plain, 'docs/new.md'), 'utf8'), 'n')
    assert.equal(await readFile(join(s.plain, 'README.md'), 'utf8'), '# plain', '范围外不复制')
    assert.equal(await exists(join(s.plain, 'notes')), false)
    assert.equal(await readFile(join(s.plain, '.env'), 'utf8'), 'S=1', '敏感文件不回写')
    // 复制过的不再出现在下一次清单里，只剩范围外的
    const p2 = await s.mgr.mergePreview(link)
    assert.deepEqual(p2.files.map((f) => f.path).sort(), ['README.md', 'notes/x.md'])
    await assert.rejects(s.mgr.mergeBack(link, p2.digest), NothingToMergeError)
  } finally { await s.tmp.cleanup() }
})

test('复制来源合回：原目录里的文件在复制之后已变过、或新增的文件已存在，标出并不覆盖', async () => {
  const s = await setup()
  try {
    const { link, repo } = await copyLink(s)
    await writeFile(join(repo, 'docs/a.md'), 'agent a'); await writeFile(join(repo, 'docs/new.md'), 'agent new'); await writeFile(join(repo, 'docs/ok.md'), 'ok')
    await writeFile(join(s.plain, 'docs/a.md'), 'user edit'); await writeFile(join(s.plain, 'docs/new.md'), 'user file')
    const p = await s.mgr.mergePreview(link)
    const by = Object.fromEntries(p.files.map((f) => [f.path, f]))
    assert.ok(by['docs/a.md'].source_changed && by['docs/new.md'].source_changed && !by['docs/ok.md'].source_changed)
    const r = await s.mgr.mergeBack(link, p.digest)
    assert.equal(r.copied, 1)
    assert.equal(await readFile(join(s.plain, 'docs/a.md'), 'utf8'), 'user edit')
    assert.equal(await readFile(join(s.plain, 'docs/new.md'), 'utf8'), 'user file')
    assert.equal(await readFile(join(s.plain, 'docs/ok.md'), 'utf8'), 'ok')
  } finally { await s.tmp.cleanup() }
})

test('复制来源合回：场景没声明交付物时全部只列不复制；原目录里的符号链接目录不被穿过', async () => {
  const s = await setup([])
  try {
    const { link, repo } = await copyLink(s)
    await writeFile(join(repo, 'docs/a.md'), 'changed')
    const p = await s.mgr.mergePreview(link)
    assert.ok(p.files.every((f) => f.out_of_scope))
    await assert.rejects(s.mgr.mergeBack(link, p.digest), NothingToMergeError)
  } finally { await s.tmp.cleanup() }
  const t = await setup()
  try {
    const { link, repo } = await copyLink(t)
    await mkdir(join(repo, 'docs/deep'), { recursive: true }); await writeFile(join(repo, 'docs/deep/n.md'), 'n')
    await mkdir(join(t.tmp.dir, 'elsewhere'))
    await symlink(join(t.tmp.dir, 'elsewhere'), join(t.plain, 'docs/deep'))
    const p = await t.mgr.mergePreview(link)
    assert.ok(p.files.find((f) => f.path === 'docs/deep/n.md')!.source_changed)
    await assert.rejects(t.mgr.mergeBack(link, p.digest), NothingToMergeError)
    assert.deepEqual(await readdir(join(t.tmp.dir, 'elsewhere')), [])
  } finally { await t.tmp.cleanup() }
})

test('管理接口 GET /scenarios/:name/dirs：要登录；param、path、q 透传；越界 403 原样回', async () => {
  const e = await startAdmin()
  try {
    const url = '/admin/api/scenarios/prd/dirs'
    assert.equal((await e.req('GET', url + '?param=project')).status, 401)
    const c = await e.login()
    assert.equal((await e.req('GET', url, { cookie: c })).status, 422, '缺 param')
    let seen: unknown[] = []
    const f = e.facade as { listDirs: AdminFacade['listDirs'] }
    f.listDirs = async (sc, pr, p, q) => { seen = [sc, pr, p, q]; return { path: p ?? null, git: false, crumbs: [], entries: [], truncated: false } }
    assert.equal((await e.req('GET', url + '?param=project', { cookie: c })).status, 200)
    assert.deepEqual(seen, ['prd', 'project', undefined, undefined])
    await e.req('GET', url + '?param=project&path=%2Fr%2Fx&q=ab', { cookie: c })
    assert.deepEqual(seen, ['prd', 'project', '/r/x', 'ab'])
    f.listDirs = async () => { throw new HttpError(403, 'path is outside the allowed roots') }
    assert.equal((await e.req('GET', url + '?param=project&path=%2Fetc', { cookie: c })).status, 403)
  } finally { await e.close() }
})

test('旧链接存的是配置键、场景后来改成 dir 参数：重试准备与合回照旧按配置键解析；新建校验不收键', async () => {
  const s = await setup()
  try {
    const cfg = testConfig(s.data, { Old: { path: s.repo } })
    const mgr = createWorkspaceManager({ dataDir: s.data, config: () => cfg, ports: createPortAllocator(s.data, cfg.preview_ports), scenario: () => s.scenario })
    const base = sampleLink({ status: 'preparing', label: '小王', params: { project: 'Old', branch: 'main' } })
    const info = await mgr.prepare(base, s.scenario)
    assert.equal(info.source_kind, 'git')
    const { preview_port, removed_paths, ...workspace } = info
    const link = { ...base, status: 'revoked' as const, preview_port, removed_paths, workspace }
    await writeFile(join(info.repo!, 'new.md'), 'n')
    const res = await mgr.mergeBack(link, (await mgr.mergePreview(link)).digest)
    assert.match(await git(s.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'), /portal\//)
    assert.ok(res.branch)
    const { validateParams } = await import('../../src/scenario/render.js')
    assert.match(validateParams(s.scenario, { project: 'Old', branch: 'main' }, cfg).join('\n'), /absolute path/)
  } finally { await s.tmp.cleanup() }
})

test('合回：来源目录被换成别的目录（与建工作区时记录的真实路径不同）时拒绝，git 与复制两种来源都一样', async () => {
  const s = await setup()
  try {
    const { link } = await copyLink(s)
    const moved = { ...link, workspace: { ...link.workspace, source: join(s.tmp.dir, 'elsewhere') } }
    await assert.rejects(s.mgr.mergePreview(moved), /no longer the one/)
    const base = sampleLink({ status: 'preparing', label: '小王', params: { project: s.repo, branch: 'main' } })
    const info = await s.mgr.prepare(base, s.scenario)
    const { preview_port, removed_paths, ...workspace } = info
    const g = { ...base, status: 'revoked' as const, preview_port, removed_paths, workspace: { ...workspace, source: join(s.tmp.dir, 'elsewhere') } }
    await assert.rejects(s.mgr.mergePreview(g), /no longer the one/)
  } finally { await s.tmp.cleanup() }
})

test('复制来源合回：复制后基线更新（0600、原子写），再次预览不再把已复制的文件当作变化', async () => {
  const s = await setup()
  try {
    const { link, repo } = await copyLink(s)
    await writeFile(join(repo, 'docs/a.md'), 'a2'); await writeFile(join(repo, 'docs/b.md'), 'b')
    const r = await s.mgr.mergeBack(link, (await s.mgr.mergePreview(link)).digest)
    assert.equal(r.copied, 2)
    const { stat } = await import('node:fs/promises')
    assert.equal((await stat(join(s.data, 'links', link.id, 'copy-base.json'))).mode & 0o777, 0o600)
    assert.deepEqual((await s.mgr.mergePreview(link)).files, [])
  } finally { await s.tmp.cleanup() }
})
