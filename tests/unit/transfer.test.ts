import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readdir, realpath, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { loadScenarios } from '../../src/scenario/registry.js'
import { copyDirectory } from '../../src/workspace/dircopy.js'
import { ensureTransferDirs, prepareTransfer, transferFolderName, transferRootOf, TransferError } from '../../src/workspace/transfer.js'
import type { PortalConfig } from '../../src/types/config.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp } from '../helpers/tmpData.js'

const cfg = { projects: { Proj: { path: '/srv/proj' } } } as unknown as PortalConfig
const man = (over: Partial<ScenarioManifest>): ScenarioManifest => ({
  name: 'x', title: 't', summary: 's', card: { description: 'd', artifacts: [], notes: [] },
  params: [{ key: 'project', label: 'p', required: true, type: 'dir', roots: ['/'] }, { key: 'branch', label: 'b', required: false, type: 'branch' }],
  workspace: { kind: 'empty-dir' }, ...over,
})

test('解析（声明）：{param:键} 取参数所选目录，project 参数取配置登记的目录；~ 展开；固定绝对路径照用', () => {
  assert.deepEqual(transferRootOf(cfg, man({ transfer_dir: '{param:project}' }), { project: '/work/a' }), { ok: true, path: '/work/a' })
  assert.deepEqual(transferRootOf(cfg, man({ transfer_dir: '{param:project}/sub' }), { project: '/work/a' }), { ok: true, path: '/work/a/sub' })
  assert.deepEqual(transferRootOf(cfg, man({ transfer_dir: '{param:project}' }), { project: 'Proj' }), { ok: true, path: '/srv/proj' }, '旧参数存配置键')
  assert.deepEqual(transferRootOf(cfg, man({ transfer_dir: '~/transfers' }), {}), { ok: true, path: join(homedir(), 'transfers') })
  assert.deepEqual(transferRootOf(cfg, man({ transfer_dir: '/var/shared' }), { project: '/work/a' }), { ok: true, path: '/var/shared' }, '声明优先于参数')
  const miss = transferRootOf(cfg, man({ transfer_dir: '{param:project}' }), {})
  assert.equal(miss?.ok, false)
  assert.equal(transferRootOf(cfg, man({ transfer_dir: 'relative/dir' }), {})?.ok, false)
})

test('解析（缺省）：取第一个有值的 dir 或 project 参数；branch 参数不算', () => {
  assert.deepEqual(transferRootOf(cfg, man({}), { project: '/work/a', branch: 'main' }), { ok: true, path: '/work/a' })
  const legacy = man({ params: [{ key: 'repo', label: 'r', required: true, type: 'project' }] })
  assert.deepEqual(transferRootOf(cfg, legacy, { repo: 'Proj' }), { ok: true, path: '/srv/proj' })
})

test('解析（回落）：没有 dir 与 project 参数，或参数没有值，返回 null（往来文件留在 data/）', () => {
  assert.equal(transferRootOf(cfg, man({ params: [{ key: 'who', label: 'w', required: true, type: 'string' }] }), { who: 'x' }), null)
  assert.equal(transferRootOf(cfg, man({ params: [] }), {}), null)
  assert.equal(transferRootOf(cfg, man({}), {}), null)
})

test('目录名：<YYYYMMDD>-<备注名>-<链接id>，备注名去掉路径分隔与首尾点空白', () => {
  const l = sampleLink({ id: 'lk_abc12345', label: ' ../产品/经理 甲 ', created_at: new Date(2026, 10, 30, 9, 0).toISOString() })
  const n = transferFolderName(l)
  assert.equal(n, '20261130-产品经理_甲-lk_abc12345')
  assert.ok(!n.includes('/'))
  assert.equal(transferFolderName({ ...l, label: '' }), '20261130-link-lk_abc12345')
})

test('prepareTransfer：建 .tmp/transfer/<链接目录>/{收到,发出}，transfer 权限 0700，重复调用不动已有文件', async () => {
  const t = await makeTmp('transfer-unit')
  try {
    const root = join(t.dir, 'proj'); await mkdir(root)
    const link = sampleLink({ id: 'lk_unit0001', label: '甲' })
    const info = await prepareTransfer(link, root, [join(t.dir, 'data')])
    const real = await realpath(root)
    assert.equal(info.root, real)
    assert.equal(info.in, join(info.dir, '收到')); assert.equal(info.out, join(info.dir, '发出'))
    assert.ok(info.dir.startsWith(join(real, '.tmp', 'transfer') + '/'))
    assert.equal((await stat(join(real, '.tmp', 'transfer'))).mode & 0o777, 0o700)
    assert.equal((await stat(info.in)).mode & 0o777, 0o700)
    await writeFile(join(info.in, 'keep.txt'), 'x')
    const again = await prepareTransfer(link, root, [join(t.dir, 'data')])
    assert.deepEqual(again, info)
    assert.deepEqual(await readdir(info.in), ['keep.txt'])
  } finally { await t.cleanup() }
})

test('prepareTransfer：目录不存在、是文件、落在门户 data 或 scenarios 内（含符号链接绕入）一律拒绝，且不建任何目录', async () => {
  const t = await makeTmp('transfer-unit')
  try {
    const data = join(t.dir, 'data'); const scenarios = join(t.dir, 'scenarios')
    await mkdir(join(data, 'sub'), { recursive: true }); await mkdir(scenarios)
    const file = join(t.dir, 'afile'); await writeFile(file, 'x')
    const link = sampleLink({ id: 'lk_unit0002' })
    const code = async (p: string): Promise<string> => {
      try { await prepareTransfer(link, p, [data, scenarios]); return 'ok' } catch (e) { return e instanceof TransferError ? e.code : String(e) }
    }
    assert.equal(await code(join(t.dir, 'missing')), 'transfer_dir_invalid')
    assert.equal(await code(file), 'transfer_dir_invalid')
    assert.equal(await code(data), 'transfer_dir_forbidden')
    assert.equal(await code(join(data, 'sub')), 'transfer_dir_forbidden')
    assert.equal(await code(scenarios), 'transfer_dir_forbidden')
    await symlink(join(data, 'sub'), join(t.dir, 'viaLink'))
    assert.equal(await code(join(t.dir, 'viaLink')), 'transfer_dir_forbidden')
    assert.deepEqual(await readdir(join(data, 'sub')), [])
    assert.deepEqual(await readdir(scenarios), [])
  } finally { await t.cleanup() }
})

test('ensureTransferDirs：.tmp 或 transfer 被换成指向别处的符号链接时失败，不往外写', async () => {
  const t = await makeTmp('transfer-unit')
  try {
    const root = join(t.dir, 'proj'); await mkdir(root)
    const info = await prepareTransfer(sampleLink({ id: 'lk_unit0003' }), root, [])
    const outside = join(t.dir, 'outside'); await mkdir(outside)
    const { rm } = await import('node:fs/promises')
    await rm(join(info.root, '.tmp'), { recursive: true }); await symlink(outside, join(info.root, '.tmp'))
    await assert.rejects(ensureTransferDirs(info), (e: unknown) => e instanceof TransferError)
    assert.deepEqual(await readdir(outside), [], '符号链接的目标里没有被建出任何东西')
  } finally { await t.cleanup() }
})

test('普通目录复制成工作区时跳过 .tmp/transfer（往来文件归档不进代理工作区）', async () => {
  const t = await makeTmp('transfer-unit')
  try {
    const src = join(t.dir, 'src'); await mkdir(join(src, '.tmp', 'transfer', 'a'), { recursive: true })
    await writeFile(join(src, '.tmp', 'transfer', 'a', 'up.txt'), 'secret'); await writeFile(join(src, 'README.md'), 'hi')
    const r = await copyDirectory(src, join(t.dir, 'dest'), { patterns: [], maxFileBytes: 1e6, maxTotalBytes: 1e7 })
    assert.deepEqual(Object.keys(r.baseline), ['README.md'])
    assert.ok(r.skipped.includes('.tmp/transfer/'))
  } finally { await t.cleanup() }
})

async function problems(extra: Record<string, unknown>, params?: unknown[]): Promise<string> {
  const t = await makeTmp('manifest')
  try {
    const d = join(t.dir, 'x'); await mkdir(d, { recursive: true })
    const m = { name: 'x', title: 't', summary: 's', card: { description: 'd', artifacts: [], notes: [] },
      params: params ?? [{ key: 'project', label: 'p', required: true, type: 'dir', roots: ['/'] }, { key: 'who', label: 'w', required: false, type: 'string' }], workspace: { kind: 'empty-dir' }, ...extra }
    await writeFile(join(d, 'scenario.json'), JSON.stringify(m)); await writeFile(join(d, 'instruction.md'), 'i'); await writeFile(join(d, 'client.md'), 'c')
    await loadScenarios(t.dir); return ''
  } catch (e) { return (e as Error).message } finally { await t.cleanup() }
}

test('场景清单：transfer_dir 只收 {param:<dir 或 project 参数>}、绝对路径或 ~ 开头', async () => {
  assert.equal(await problems({ transfer_dir: '{param:project}' }), '')
  assert.equal(await problems({ transfer_dir: '/var/shared' }), '')
  assert.equal(await problems({ transfer_dir: '~/x' }), '')
  assert.match(await problems({ transfer_dir: '{param:nope}' }), /must name a declared dir or project param/)
  assert.match(await problems({ transfer_dir: '{param:who}' }), /must name a declared dir or project param/)
  assert.match(await problems({ transfer_dir: '{params.project}' }), /only \{param:<key>\} is allowed/)
  assert.match(await problems({ transfer_dir: 'rel/dir' }), /absolute path or start with ~/)
  assert.match(await problems({ transfer_dir: '' }), /non-empty string/)
})
