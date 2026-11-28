import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createWorkspaceManager } from '../../src/workspace/manager.js'
import { createPortAllocator } from '../../src/workspace/ports.js'
import { loadScenarios } from '../../src/scenario/registry.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'
import { git } from '../helpers/gitFixture.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp } from '../helpers/tmpData.js'
import { gitScenario, testConfig } from './workspaceFixture.js'

// 与真实源仓库同形：.gitignore 忽略整个 /docs/ 与构建产物，docs/index.md 是强制加入版本库的。
async function ignoringRepo(path: string): Promise<string> {
  await mkdir(join(path, 'docs'), { recursive: true })
  await git(path, 'init', '-q', '-b', 'main')
  await writeFile(join(path, '.gitignore'), '/docs/\nbin/\nobj/\n')
  await writeFile(join(path, 'README.md'), '# demo')
  await writeFile(join(path, 'docs/index.md'), '# index')
  await git(path, 'add', '-A')
  await git(path, 'add', '-f', 'docs/index.md')
  await git(path, 'commit', '-q', '-m', 'init')
  return path
}

async function setup(deliverables?: string[]) {
  const tmp = await makeTmp('mbd')
  const data = join(tmp.dir, 'data')
  const src = await ignoringRepo(join(tmp.dir, 'src'))
  const cfg = testConfig(data, { P1: { path: src } })
  const scenario: ScenarioManifest = { ...gitScenario, ...(deliverables ? { deliverables } : {}) }
  const mgr = createWorkspaceManager({ dataDir: data, config: () => cfg, ports: createPortAllocator(data, cfg.preview_ports), scenario: () => scenario })
  const base = sampleLink({ status: 'preparing', label: '小王', params: { project: 'P1', branch: 'main' }, exclude_paths: ['docs/spec/private'] })
  const info = await mgr.prepare(base, scenario)
  const { preview_port, removed_paths, ...workspace } = info
  const link = { ...base, status: 'revoked' as const, preview_port, removed_paths, workspace }
  return { tmp, src, mgr, link, repo: info.repo! }
}

async function agentWork(repo: string): Promise<void> {
  await mkdir(join(repo, 'docs/spec/private'), { recursive: true })
  await mkdir(join(repo, 'bin'), { recursive: true })
  await writeFile(join(repo, 'docs/index.md'), '# index v2')
  await writeFile(join(repo, 'docs/spec/prd.md'), '# prd')
  await writeFile(join(repo, 'docs/spec/proto.html'), '<html></html>')
  await writeFile(join(repo, 'docs/spec/private/x.md'), 'excluded by link')
  await writeFile(join(repo, 'docs/spec/token.key'), 'sensitive')
  await writeFile(join(repo, 'docs/other.md'), 'outside deliverables')
  await writeFile(join(repo, 'bin/x.dll'), 'build output')
}

test('交付物声明：被源仓库忽略的 docs/spec 新文件进预览并标注，bin/x.dll 与声明之外的忽略文件不进', async () => {
  const { tmp, mgr, link, repo } = await setup(['docs/spec/**', 'docs/index.md'])
  try {
    await agentWork(repo)
    const p = await mgr.mergePreview(link)
    const byPath = Object.fromEntries(p.files.map((f) => [f.path, f]))
    assert.deepEqual(Object.keys(byPath).sort(), ['docs/index.md', 'docs/spec/prd.md', 'docs/spec/proto.html'])
    assert.deepEqual(byPath['docs/index.md'], { path: 'docs/index.md', status: 'modified', is_doc: true })
    assert.deepEqual(byPath['docs/spec/prd.md'], { path: 'docs/spec/prd.md', status: 'added', is_doc: true, ignored_by_source: true })
    assert.equal(byPath['docs/spec/proto.html']!.ignored_by_source, true)
  } finally { await tmp.cleanup() }
})

test('交付物声明：合回提交含 docs/spec 下新文件，隐藏路径规则优先于声明', async () => {
  const { tmp, src, mgr, link, repo } = await setup(['docs/spec/**', 'docs/index.md'])
  try {
    await agentWork(repo)
    const res = await mgr.mergeBack(link, (await mgr.mergePreview(link)).digest)
    const diff = (await git(src, 'diff', '--name-status', 'main', res.branch)).trim().split('\n').sort()
    assert.deepEqual(diff, ['A\tdocs/spec/prd.md', 'A\tdocs/spec/proto.html', 'M\tdocs/index.md'])
    assert.equal((await git(src, 'show', res.branch + ':docs/spec/prd.md')).trim(), '# prd')
  } finally { await tmp.cleanup() }
})

test('未声明交付物时行为不变：只有被追踪的 docs/index.md 出现在预览', async () => {
  for (const decl of [undefined, []] as (string[] | undefined)[]) {
    const { tmp, mgr, link, repo } = await setup(decl)
    try {
      await agentWork(repo)
      const p = await mgr.mergePreview(link)
      assert.deepEqual(p.files.map((f) => f.path), ['docs/index.md'])
      assert.equal(p.files[0]!.ignored_by_source, undefined)
    } finally { await tmp.cleanup() }
  }
})

test('交付物声明：`*` 不跨目录，`**` 跨目录，结尾 / 表示目录下全部', async () => {
  const { tmp, mgr, link, repo } = await setup(['docs/spec/*.md', 'docs/deep/'])
  try {
    await mkdir(join(repo, 'docs/spec/sub'), { recursive: true })
    await mkdir(join(repo, 'docs/deep/a/b'), { recursive: true })
    await writeFile(join(repo, 'docs/spec/a.md'), 'a')
    await writeFile(join(repo, 'docs/spec/b.html'), 'b')
    await writeFile(join(repo, 'docs/spec/sub/c.md'), 'c')
    await writeFile(join(repo, 'docs/deep/a/b/d.txt'), 'd')
    const p = await mgr.mergePreview(link)
    assert.deepEqual(p.files.map((f) => f.path).sort(), ['docs/deep/a/b/d.txt', 'docs/spec/a.md'])
  } finally { await tmp.cleanup() }
})

async function loadWith(deliverables: unknown): Promise<unknown> {
  const tmp = await makeTmp('deliv-load')
  try {
    const dir = join(tmp.dir, 'demo')
    await mkdir(dir, { recursive: true })
    const m = { ...gitScenario, name: 'demo', deliverables }
    await writeFile(join(dir, 'scenario.json'), JSON.stringify(m))
    await writeFile(join(dir, 'instruction.md'), 'i'); await writeFile(join(dir, 'client.md'), 'c')
    return await loadScenarios(tmp.dir).then((s) => s.get('demo')?.deliverables, (e: unknown) => ({ error: (e as { errors: string[] }).errors.join('；') }))
  } finally { await tmp.cleanup() }
}

test('场景加载：合法的交付物声明通过；含 ..、绝对路径、指向 .git、非字符串数组的一律拒绝', async () => {
  assert.deepEqual(await loadWith(['docs/spec/**', 'docs/index.md']), ['docs/spec/**', 'docs/index.md'])
  assert.equal(await loadWith(undefined), undefined)
  for (const bad of [['../x'], ['docs/../../x'], ['/etc/passwd'], ['.git/config'], ['**/.git/**'], ['docs/.GIT /x'], [''], [1], 'docs/**', ['a\\b']]) {
    const r = await loadWith(bad) as { error?: string }
    assert.match(r?.error ?? '', /deliverables/, JSON.stringify(bad))
  }
})
