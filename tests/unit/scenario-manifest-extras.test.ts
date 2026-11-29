import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { loadScenarios } from '../../src/scenario/registry.js'
import { forbiddenRulesOf } from '../../src/engine/forbidden.js'
import { renderActionList } from '../../src/tasks/actionsText.js'
import { makeTmp } from '../helpers/tmpData.js'

const base = (over: Record<string, unknown>): Record<string, unknown> => ({
  name: 'x', title: 't', summary: 's', card: { description: 'd', artifacts: [], notes: [] },
  params: [{ key: 'who', label: 'w', required: true, type: 'string' }], workspace: { kind: 'empty-dir' }, ...over,
})
async function load(over: Record<string, unknown>, files: Record<string, string> = {}): ReturnType<typeof loadScenarios> {
  const t = await makeTmp('manifest')
  try {
    const d = join(t.dir, 'x'); await mkdir(d, { recursive: true })
    await writeFile(join(d, 'scenario.json'), JSON.stringify(base(over)))
    await writeFile(join(d, 'instruction.md'), 'i'); await writeFile(join(d, 'client.md'), 'c')
    for (const [k, v] of Object.entries(files)) await writeFile(join(d, k), v)
    return await loadScenarios(t.dir)
  } finally { await t.cleanup() }
}
const problems = async (over: Record<string, unknown>, files?: Record<string, string>): Promise<string> => {
  try { await load(over, files); return '' } catch (e) { return (e as Error).message }
}

test('host_actions：合法声明通过，可用 {scenario_data} 与 {params.*}', async () => {
  const m = await load({ host_actions: { go_1: { command: ['{node_path}', '{scenario_dir}/a.mjs', '{scenario_data}', '{params.who}'], description: '做事', timeout_s: 5, max_output_kb: 2, max_per_minute: 3 } } })
  assert.equal(m.get('x')!.host_actions!.go_1.timeout_s, 5)
})

test('host_actions：名字、命令、说明、数值范围、未知变量逐条报错', async () => {
  const msg = await problems({ host_actions: {
    'Bad-Name': { command: ['a'], description: 'd' },
    a: { command: [], description: 'd' },
    b: { command: ['x', '{nope}'], description: 'd' },
    c: { command: ['x'] },
    d: { command: ['x'], description: 'd', timeout_s: 0, max_output_kb: 1000, max_per_minute: 1.5 },
  } })
  for (const s of ['Bad-Name: name must match', 'host_actions.a.command must be', 'unknown template variable {nope}', 'host_actions.c.description', 'host_actions.d.timeout_s', 'host_actions.d.max_output_kb', 'host_actions.d.max_per_minute']) assert.ok(msg.includes(s), s + '\n' + msg)
  assert.ok((await problems({ host_actions: [] })).includes('host_actions must be an object'))
})

test('outbound_forbidden：读文件并编译；缺文件、坏 JSON、坏正则、未知变量都在加载期报错', async () => {
  const ok = await load({ outbound_forbidden: { file: '{scenario_dir}/f.json' } }, { 'f.json': JSON.stringify({ terms: ['甲'], patterns: ['乙\\d'] }) })
  const rules = forbiddenRulesOf(ok.get('x'))!
  assert.equal(rules.patterns.length, 1); assert.deepEqual(rules.terms, ['甲'])
  assert.ok((await problems({ outbound_forbidden: { file: '{scenario_dir}/none.json' } })).includes('not readable valid JSON'))
  assert.ok((await problems({ outbound_forbidden: { file: '{scenario_dir}/f.json' } }, { 'f.json': '{' })).includes('not readable valid JSON'))
  assert.ok((await problems({ outbound_forbidden: { file: '{scenario_dir}/f.json' } }, { 'f.json': '{"patterns":["("]}' })).includes('无效正则'))
  assert.ok((await problems({ outbound_forbidden: { file: '{workspace}/f.json' } })).includes('only {scenario_dir}'))
  assert.ok((await problems({ outbound_forbidden: {} })).includes('outbound_forbidden.file'))
})

test('动作清单：没有声明为空串；有声明列出名字、说明与时限', () => {
  assert.equal(renderActionList(base({}) as never, 'node cli.mjs'), '')
  const text = renderActionList(base({ host_actions: { a: { command: ['x'], description: '甲事' }, b: { command: ['x'], description: '乙事', timeout_s: 9 } } }) as never, 'node cli.mjs')
  assert.ok(text.includes('node cli.mjs action <动作名> --input <JSON 文件>'))
  assert.ok(text.includes('- a：甲事（超时 60 秒）') && text.includes('- b：乙事（超时 9 秒）'))
})
