import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TEMPLATE_VAR_NAMES, templateVars } from '../../src/core/vars.js'
import type { Core } from '../../src/core/context.js'
import type { LinkRecord } from '../../src/types/link.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'

test('templateVars 的键（去掉 params.*）与 TEMPLATE_VAR_NAMES 一致：两处清单不得漂移', () => {
  const core = {
    cfg: () => ({
      data_dir: '/data', public_base: 'http://portal.example:8080', skills_dir: '/skills',
      inbound: { cidrs: ['10.0.0.0/8'] }, limits: { ask_cli_wait_seconds: 120 },
    }),
    nodePath: '/usr/bin/node', repoRoot: '/repo', scenarioDir: (n: string) => '/scenarios/' + n,
  } as unknown as Core
  const link = { id: 'l1', preview_port: 7300, self_test: false, envelope_tag: 'tag', params: { project: 'p', branch: 'b' } } as unknown as LinkRecord
  const keys = Object.keys(templateVars(core, link, { name: 'x' } as ScenarioManifest)).filter((k) => !k.startsWith('params.'))
  assert.deepEqual([...keys].sort(), [...TEMPLATE_VAR_NAMES].sort())
})
