import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, realpath, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { DIR_LIST_LIMIT, listDirs, OutsideRootsError, resolveDirParam, resolveSource } from '../../src/workspace/dirs.js'
import { scenarioOptions } from '../../src/scenario/options.js'
import { validateParams } from '../../src/scenario/render.js'
import type { ScenarioManifest, ScenarioParam } from '../../src/types/scenario.js'
import { makeGitRepo } from '../helpers/gitFixture.js'
import { makeTmp } from '../helpers/tmpData.js'
import { testConfig } from '../integration/workspaceFixture.js'

/** root/ 下：repoA(git)、plain、.hidden(git)、node_modules、id_rsa_keys(敏感名)、link-in→repoA、link-out→根外仓库；根外另有仓库。 */
async function layout(git: ScenarioParam['git'] = 'optional') {
  const tmp = await makeTmp('pdirs')
  const root = join(tmp.dir, 'root')
  await mkdir(root)
  await makeGitRepo(join(root, 'repoA'), { 'a.txt': 'x' })
  await mkdir(join(root, 'plain/inner'), { recursive: true })
  await makeGitRepo(join(root, '.hidden'), { 'a.txt': 'x' })
  await makeGitRepo(join(root, 'node_modules'), { 'a.txt': 'x' })
  await makeGitRepo(join(root, 'id_rsa_keys'), { 'a.txt': 'x' })
  await makeGitRepo(join(root, 'plain/inner/deepRepo'), { 'a.txt': 'x' })
  const outside = await makeGitRepo(join(tmp.dir, 'outside'), { 'a.txt': 'x' })
  await symlink(join(root, 'repoA'), join(root, 'link-in'))
  await symlink(outside, join(root, 'link-out'))
  const param: ScenarioParam = { key: 'project', label: '项目', required: true, type: 'dir', roots: [root], ...(git ? { git } : {}) }
  const scenario: ScenarioManifest = {
    name: 's', title: 't', summary: 's', card: { description: 'd', artifacts: [], notes: [] },
    params: [param, { key: 'branch', label: '分支', required: true, type: 'branch', depends_on: 'project' }],
    workspace: { kind: 'git-clone', project_param: 'project', branch_param: 'branch' },
  }
  return { tmp, root: await realpath(root), outside: await realpath(outside), cfg: testConfig(join(tmp.dir, 'data'), {}), param, scenario }
}

test('列根目录：各根；不存在的根略去', async () => {
  const { tmp, root, cfg, param } = await layout()
  try {
    const l = await listDirs(cfg, { ...param, roots: [root, join(tmp.dir, 'nope')] })
    assert.equal(l.path, null)
    assert.deepEqual(l.entries.map((e) => e.path), [root])
  } finally { await tmp.cleanup() }
})

test('列目录：只列普通子目录，带 git 标记；点目录、node_modules、敏感名、指到根外的符号链接不列', async () => {
  const { tmp, root, cfg, param } = await layout()
  try {
    const l = await listDirs(cfg, param, root)
    assert.deepEqual(l.entries.map((e) => [e.name, e.git]), [['link-in', true], ['plain', false], ['repoA', true]])
    assert.equal(l.entries[0].path, join(root, 'repoA'), '根内符号链接列成真实路径')
    assert.equal(l.truncated, false)
    assert.deepEqual(l.crumbs, [{ name: root, path: root }])
    const sub = await listDirs(cfg, param, join(root, 'plain'))
    assert.deepEqual(sub.crumbs.map((c) => c.name), [root, 'plain'])
    assert.equal(sub.git, false)
    assert.equal((await listDirs(cfg, param, join(root, 'repoA'))).git, true)
    assert.ok((await listDirs(cfg, { ...param, git: 'none' }, root)).entries.every((e) => !e.git), 'git 为 none 时不标 git')
  } finally { await tmp.cleanup() }
})

test('列目录：根外、符号链接逃逸、点目录、敏感目录、node_modules、相对路径、不存在、文件路径都拒绝', async () => {
  const { tmp, root, outside, cfg, param } = await layout()
  try {
    for (const p of [outside, join(root, '..'), join(root, 'link-out'), join(root, '.hidden'), join(root, 'node_modules'), join(root, 'id_rsa_keys'), 'root', join(root, 'nope'), join(root, 'plain/../../outside'), join(root, 'repoA/a.txt')]) {
      await assert.rejects(listDirs(cfg, param, p), OutsideRootsError, p)
    }
  } finally { await tmp.cleanup() }
})

test('列目录：名称过滤在截断之前生效；超过上限排序截断并标出', async () => {
  const { tmp, root, cfg, param } = await layout()
  try {
    const big = join(root, 'big')
    await mkdir(big)
    for (let i = 0; i < DIR_LIST_LIMIT + 5; i++) await mkdir(join(big, 'd' + String(i).padStart(4, '0')))
    await mkdir(join(big, 'needle'))
    const l = await listDirs(cfg, param, big)
    assert.equal(l.entries.length, DIR_LIST_LIMIT)
    assert.equal(l.truncated, true)
    assert.equal(l.entries[0].name, 'd0000')
    const f = await listDirs(cfg, param, big, 'NEEDLE')
    assert.deepEqual(f.entries.map((e) => e.name), ['needle'])
    assert.equal(f.truncated, false)
  } finally { await tmp.cleanup() }
})

test('resolveDirParam：根内目录可选（git 与否按声明）；根外、符号链接逃逸、点目录、敏感目录、不存在、相对路径、文件不可选', async () => {
  const { tmp, root, outside, cfg, param } = await layout()
  try {
    assert.deepEqual(resolveDirParam(cfg, param, join(root, 'repoA')), { ok: true, path: join(root, 'repoA'), git: true })
    assert.deepEqual(resolveDirParam(cfg, param, join(root, 'link-in')), { ok: true, path: join(root, 'repoA'), git: true })
    assert.deepEqual(resolveDirParam(cfg, param, join(root, 'plain')), { ok: true, path: join(root, 'plain'), git: false })
    assert.deepEqual(resolveDirParam(cfg, param, join(root, 'plain/inner/deepRepo')), { ok: true, path: join(root, 'plain/inner/deepRepo'), git: true })
    const sub = join(root, 'repoA/sub'); await mkdir(sub)
    assert.deepEqual(resolveDirParam(cfg, param, sub), { ok: true, path: sub, git: false }, '仓库内的子目录是普通目录')
    assert.deepEqual(resolveDirParam(cfg, { ...param, git: 'none' }, join(root, 'repoA')), { ok: true, path: join(root, 'repoA'), git: false })
    for (const bad of [outside, join(root, 'link-out'), join(root, '.hidden'), join(root, 'node_modules'), join(root, 'id_rsa_keys'), join(root, 'nope'), 'relative/path', join(root, 'repoA/a.txt')]) {
      assert.equal(resolveDirParam(cfg, param, bad).ok, false, bad)
    }
  } finally { await tmp.cleanup() }
})

test('git 为 required：非 git 目录与仓库内子目录不可选', async () => {
  const { tmp, root, cfg, param } = await layout('required')
  try {
    assert.equal(resolveDirParam(cfg, param, join(root, 'repoA')).ok, true)
    assert.match((resolveDirParam(cfg, param, join(root, 'plain')) as { reason: string }).reason, /git repository/)
    await mkdir(join(root, 'repoA/sub'))
    assert.equal(resolveDirParam(cfg, param, join(root, 'repoA/sub')).ok, false)
  } finally { await tmp.cleanup() }
})

test('validateParams：git 目录必须选分支且分支要存在；非 git 目录不得带分支；根外与不可选目录报错', async () => {
  const { tmp, root, outside, cfg, scenario } = await layout()
  try {
    const v = (p: Record<string, string>) => validateParams(scenario, p, cfg).join('\n')
    assert.equal(v({ project: join(root, 'repoA'), branch: 'main' }), '')
    assert.match(v({ project: join(root, 'repoA') }), /missing required param: branch/)
    assert.match(v({ project: join(root, 'repoA'), branch: 'nope' }), /branch not found/)
    assert.equal(v({ project: join(root, 'plain') }), '')
    assert.match(v({ project: join(root, 'plain'), branch: 'main' }), /not applicable/)
    assert.match(v({ project: outside, branch: 'main' }), /outside the allowed roots/)
    assert.match(v({}), /missing required param: project/)
    assert.doesNotMatch(v({}), /branch/)
    const req = { ...scenario, params: [{ ...scenario.params[0], git: 'required' as const }, scenario.params[1]] }
    assert.match(validateParams(req, { project: join(root, 'plain') }, cfg).join('\n'), /git repository/)
  } finally { await tmp.cleanup() }
})

test('scenarioOptions：依赖 dir 的分支只在所选目录是 git 仓库时有选项；旧 project 参数照旧取配置键与分支', async () => {
  const { tmp, root, cfg, scenario } = await layout()
  try {
    assert.deepEqual(scenarioOptions(scenario, 'branch', { project: join(root, 'repoA') }, cfg), ['main'])
    assert.deepEqual(scenarioOptions(scenario, 'branch', { project: join(root, 'plain') }, cfg), [])
    assert.deepEqual(scenarioOptions(scenario, 'branch', {}, cfg), [])
    assert.deepEqual(scenarioOptions(scenario, 'project', {}, cfg), [])
    const legacy: ScenarioManifest = { ...scenario, params: [{ key: 'project', label: 'p', required: true, type: 'project' }, scenario.params[1]] }
    const c2 = { ...cfg, projects: { K: { path: join(root, 'repoA') } } }
    assert.deepEqual(scenarioOptions(legacy, 'project', {}, c2), ['K'])
    assert.deepEqual(scenarioOptions(legacy, 'branch', { project: 'K' }, c2), ['main'])
    assert.deepEqual(validateParams(legacy, { project: 'K', branch: 'main' }, c2), [])
    assert.equal(resolveSource(c2, legacy, { project: 'K' }).ok, true)
    assert.equal(resolveSource(c2, legacy, { project: join(root, 'repoA') }).ok, false, '旧 project 参数不收绝对路径')
  } finally { await tmp.cleanup() }
})
