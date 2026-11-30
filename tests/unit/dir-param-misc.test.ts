import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { clientVars, templateVars } from '../../src/core/vars.js'
import { copyDirectory } from '../../src/workspace/dircopy.js'
import { isRepoTop, resolveDirParam } from '../../src/workspace/dirs.js'
import type { Core } from '../../src/core/context.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'
import { makeTmp } from '../helpers/tmpData.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { testConfig } from '../integration/workspaceFixture.js'

test('clientVars：dir 参数（宿主绝对路径）不给对方看的文本，其他参数照旧', () => {
  const m = { name: 'x', params: [{ key: 'where', type: 'dir', label: 'w', required: true, roots: ['/a'] }, { key: 'note', type: 'string', label: 'n', required: false }] } as unknown as ScenarioManifest
  const core = { cfg: () => testConfig('/d', {}), nodePath: 'node', repoRoot: '/r', scenarioDir: () => '/s' } as unknown as Core
  const link = sampleLink({ params: { where: '/Users/x/projects/p', note: 'hi' } })
  assert.equal(templateVars(core, link, m)['params.where'], '/Users/x/projects/p')
  const c = clientVars(core, link, m)
  assert.equal(c['params.where'], undefined)
  assert.equal(c['params.note'], 'hi')
})

test('git 标记与服务端共用同一判据：.git 存在即顶层，空的 .git 目录也算（后续按 git 报错而不是静默当普通目录）', async () => {
  const t = await makeTmp('gitflag')
  try {
    await mkdir(join(t.dir, 'a/.git'), { recursive: true }); await mkdir(join(t.dir, 'b/sub'), { recursive: true })
    assert.equal(isRepoTop(join(t.dir, 'a')), true)
    assert.equal(isRepoTop(join(t.dir, 'b')), false)
    assert.equal(isRepoTop(join(t.dir, 'b/sub')), false)
    const p = { key: 'p', label: 'p', required: true, type: 'dir' as const, roots: [t.dir], git: 'required' as const }
    assert.equal(resolveDirParam(testConfig('/d', {}), p, join(t.dir, 'a')).ok, true)
  } finally { await t.cleanup() }
})

test('copyDirectory：.git 带尾部空格与点、大小写不同的 node_modules 也跳过；复制时被换成符号链接的文件不跟随', async () => {
  const t = await makeTmp('dcopy')
  try {
    const src = join(t.dir, 'src'); await mkdir(join(src, 'Node_Modules'), { recursive: true }); await mkdir(join(src, '.git. '), { recursive: true })
    await writeFile(join(src, 'Node_Modules/x.js'), 'x'); await writeFile(join(src, '.git. /config'), 'c'); await writeFile(join(src, 'ok.md'), 'ok')
    await writeFile(join(t.dir, 'secret.txt'), 'S'); await symlink(join(t.dir, 'secret.txt'), join(src, 'link.md'))
    const r = await copyDirectory(src, join(t.dir, 'dest'), { patterns: [], maxFileBytes: 1 << 20, maxTotalBytes: 1 << 24 })
    assert.deepEqual(Object.keys(r.baseline), ['ok.md'])
    assert.ok(r.skipped.includes('Node_Modules/') && r.skipped.includes('.git. /') && r.skipped.includes('link.md（符号链接）'), r.skipped.join('|'))
  } finally { await t.cleanup() }
})
