import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { renderTemplate, validateParams } from '../../src/scenario/render.js'
import { loadScenarios } from '../../src/scenario/registry.js'
import { listBranches, scenarioOptions } from '../../src/scenario/options.js'
import { ValidationError } from '../../src/util/errors.js'
import { git, makeGitRepo } from '../helpers/gitFixture.js'
import { makeTmp } from '../helpers/tmpData.js'
import { testConfig, gitScenario } from '../integration/workspaceFixture.js'

test('renderTemplate：替换变量与 params.<key>', () => {
  const out = renderTemplate('链接 {link_id} 项目 {params.project}，端口 {preview_port}', {
    link_id: 'lk_1', 'params.project': 'Ace', preview_port: '7310',
  })
  assert.equal(out, '链接 lk_1 项目 Ace，端口 7310')
})

test('renderTemplate：未知变量一次报出全部，抛 ValidationError', () => {
  assert.throws(() => renderTemplate('{a} {nope} {params.x} {nope}', { a: '1' }), (e: unknown) => {
    assert.ok(e instanceof ValidationError)
    assert.equal(e.errors.length, 2)
    assert.match(e.errors.join('\n'), /nope/)
    assert.match(e.errors.join('\n'), /params\.x/)
    return true
  })
})

test('renderTemplate：令牌、代理密钥、管理员姓名不是变量', () => {
  for (const v of ['token', 'agent_key', 'admin_name']) {
    assert.throws(() => renderTemplate('{' + v + '}', { link_id: 'x' }), ValidationError)
  }
})

test('renderTemplate：替换值里的花括号与 $ 不被二次展开，非变量花括号原样保留', () => {
  const out = renderTemplate('{"a": 1} {} {x} $& {y}', { x: '{y}', y: "$&'$1" })
  assert.equal(out, "{\"a\": 1} {} {y} $& $&'$1")
})

async function twoBranchRepo(path: string): Promise<string> {
  await makeGitRepo(path, { 'a.txt': 'a' })
  await git(path, 'branch', 'dev')
  return path
}

test('validateParams：一次返回全部错误（缺必填、项目不在白名单、select 非法值）', async () => {
  const tmp = await makeTmp('render')
  try {
    const cfg = testConfig(tmp.dir, { P1: { path: await twoBranchRepo(join(tmp.dir, 'p1')) } })
    const m = { ...gitScenario, params: [...gitScenario.params, { key: 'mode', label: '模式', required: false, type: 'select' as const, options: ['a', 'b'] }] }
    const errs = validateParams(m, { project: 'NOPE', mode: 'c' }, cfg)
    assert.equal(errs.length, 3)
    assert.match(errs.join('\n'), /branch/)
    assert.match(errs.join('\n'), /NOPE/)
    assert.match(errs.join('\n'), /mode/)
  } finally { await tmp.cleanup() }
})

test('validateParams：合法参数返回空数组；分支必须在源仓库 refs/heads 内', async () => {
  const tmp = await makeTmp('render')
  try {
    const cfg = testConfig(tmp.dir, { P1: { path: await twoBranchRepo(join(tmp.dir, 'p1')) } })
    assert.deepEqual(validateParams(gitScenario, { project: 'P1', branch: 'dev' }, cfg), [])
    const errs = validateParams(gitScenario, { project: 'P1', branch: 'ghost' }, cfg)
    assert.equal(errs.length, 1)
    assert.match(errs[0], /ghost/)
  } finally { await tmp.cleanup() }
})

test('validateParams：项目路径不是 git 仓库、出现未声明的参数都报错；可选参数可缺', async () => {
  const tmp = await makeTmp('render')
  try {
    await mkdir(join(tmp.dir, 'plain'))
    const cfg = testConfig(tmp.dir, { P2: { path: join(tmp.dir, 'plain') } })
    const errs = validateParams(gitScenario, { project: 'P2', branch: 'main', extra: '1' }, cfg)
    assert.equal(errs.length, 2)
    assert.match(errs.join('\n'), /git/)
    assert.match(errs.join('\n'), /extra/)
    const m = { ...gitScenario, params: [{ key: 'note', label: '备注', required: false, type: 'string' as const }], workspace: { kind: 'empty-dir' as const } }
    assert.deepEqual(validateParams(m, {}, cfg), [])
  } finally { await tmp.cleanup() }
})

test('scenarioOptions：project 取配置键，branch 取所选项目的分支，select 取 options', async () => {
  const tmp = await makeTmp('render')
  try {
    const repo = await twoBranchRepo(join(tmp.dir, 'p1'))
    const cfg = testConfig(tmp.dir, { P1: { path: repo }, P2: { path: join(tmp.dir, 'none') } })
    assert.deepEqual(scenarioOptions(gitScenario, 'project', {}, cfg), ['P1', 'P2'])
    assert.deepEqual(scenarioOptions(gitScenario, 'branch', { project: 'P1' }, cfg), ['dev', 'main'])
    assert.deepEqual(scenarioOptions(gitScenario, 'branch', {}, cfg), [])
    const m = { ...gitScenario, params: [{ key: 'mode', label: 'm', required: true, type: 'select' as const, options: ['x', 'y'] }] }
    assert.deepEqual(scenarioOptions(m, 'mode', {}, cfg), ['x', 'y'])
    assert.throws(() => scenarioOptions(m, 'zzz', {}, cfg), ValidationError)
    assert.deepEqual(listBranches(repo), ['dev', 'main'])
  } finally { await tmp.cleanup() }
})

const manifestJson = (over: Record<string, unknown> = {}): string => JSON.stringify({
  name: 'alpha', title: 'A', summary: 's', card: { description: 'd', artifacts: [], notes: [] },
  params: [], workspace: { kind: 'empty-dir' }, ...over,
})

async function writeScenario(dir: string, name: string, json: string | null, files = ['instruction.md', 'client.md']): Promise<void> {
  await mkdir(join(dir, name), { recursive: true })
  if (json !== null) await writeFile(join(dir, name, 'scenario.json'), json)
  for (const f of files) await writeFile(join(dir, name, f), 'x')
}

test('loadScenarios：读取目录下全部场景，非目录条目忽略', async () => {
  const tmp = await makeTmp('reg')
  try {
    await writeScenario(tmp.dir, 'alpha', manifestJson())
    await writeScenario(tmp.dir, 'beta', manifestJson({ name: 'beta' }))
    await writeFile(join(tmp.dir, 'README.md'), 'x')
    const m = await loadScenarios(tmp.dir)
    assert.deepEqual([...m.keys()].sort(), ['alpha', 'beta'])
    assert.equal(m.get('alpha')?.title, 'A')
  } finally { await tmp.cleanup() }
})

test('loadScenarios：缺 scenario.json 或必需文件、JSON 损坏、name 与目录名不符，一次报出全部', async () => {
  const tmp = await makeTmp('reg')
  try {
    await writeScenario(tmp.dir, 'nojson', null)
    await writeScenario(tmp.dir, 'nomd', manifestJson({ name: 'nomd' }), ['instruction.md'])
    await writeScenario(tmp.dir, 'broken', '{oops')
    await writeScenario(tmp.dir, 'misnamed', manifestJson({ name: 'other' }))
    await assert.rejects(loadScenarios(tmp.dir), (e: unknown) => {
      assert.ok(e instanceof ValidationError)
      assert.equal(e.errors.length, 4)
      for (const n of ['nojson', 'nomd', 'broken', 'misnamed']) assert.match(e.errors.join('\n'), new RegExp(n))
      return true
    })
  } finally { await tmp.cleanup() }
})

test('loadScenarios：结构校验（workspace 类型、git-clone 引用的参数必须存在、参数 key 不重复）', async () => {
  const tmp = await makeTmp('reg')
  try {
    await writeScenario(tmp.dir, 'a1', manifestJson({ name: 'a1', workspace: { kind: 'nope' } }))
    await writeScenario(tmp.dir, 'a2', manifestJson({ name: 'a2', workspace: { kind: 'git-clone', project_param: 'p', branch_param: 'b' } }))
    await writeScenario(tmp.dir, 'a3', manifestJson({ name: 'a3', params: [
      { key: 'k', label: 'k', required: true, type: 'string' }, { key: 'k', label: 'k', required: true, type: 'string' }] }))
    await assert.rejects(loadScenarios(tmp.dir), (e: unknown) => {
      assert.ok(e instanceof ValidationError)
      for (const n of ['a1', 'a2', 'a3']) assert.match(e.errors.join('\n'), new RegExp(n))
      return true
    })
  } finally { await tmp.cleanup() }
})

test('loadScenarios：目录不存在返回空表', async () => {
  const tmp = await makeTmp('reg')
  try {
    assert.equal((await loadScenarios(join(tmp.dir, 'nope'))).size, 0)
  } finally { await tmp.cleanup() }
})
