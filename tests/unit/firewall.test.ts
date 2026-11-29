import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkFirewall } from '../../src/guard/firewall.js'
import { makeTmp } from '../helpers/tmpData.js'
import type { PortalConfig } from '../../src/types/config.js'

function cfg(anchor: string, over: Partial<PortalConfig> = {}): PortalConfig {
  return {
    preview_ports: { from: 7310, to: 7312 },
    inbound: { cidrs: ['192.168.0.0/16', '10.20.0.0/24'], anchor_file: anchor },
    ...over,
  } as PortalConfig
}
const rule = (port: number | string, cidr: string): string => 'pass in quick proto tcp from ' + cidr + ' to any port ' + port + '\n'

test('AC-054 池内每个端口 × 每个网段都有放行条则通过', async () => {
  const tmp = await makeTmp('fw')
  try {
    const f = join(tmp.dir, 'anchor')
    let text = '# com.dwclaude\n'
    for (const p of [7310, 7311, 7312]) for (const c of ['192.168.0.0/16', '10.20.0.0/24']) text += rule(p, c)
    await writeFile(f, text)
    assert.deepEqual(await checkFirewall(cfg(f)), { ok: true, missing: [] })
  } finally { await tmp.cleanup() }
})

test('AC-054 缺任一端口或任一网段的放行条都列出缺口（端口@网段）', async () => {
  const tmp = await makeTmp('fw')
  try {
    const f = join(tmp.dir, 'anchor')
    await writeFile(f, rule(7310, '192.168.0.0/16') + rule(7311, '192.168.0.0/16') + rule(7312, '192.168.0.0/16') + rule(7310, '10.20.0.0/24'))
    const r = await checkFirewall(cfg(f))
    assert.equal(r.ok, false)
    assert.deepEqual(r.missing, ['7311@10.20.0.0/24', '7312@10.20.0.0/24'])
  } finally { await tmp.cleanup() }
})

test('AC-054 放行条支持列表、范围与「端口@网段」写法；注释行不算', async () => {
  const tmp = await makeTmp('fw')
  try {
    const f = join(tmp.dir, 'anchor')
    await writeFile(f, [
      '# pass in from 192.168.0.0/16 to any port 7310:7312',
      'pass in quick proto tcp from 192.168.0.0/16 to any port { 7310, 7311 }',
      'pass in quick proto tcp from 192.168.0.0/16 to any port 7312',
      'pass in quick proto tcp from 10.20.0.0/24 to any port 7310:7312',
      '',
    ].join('\n'))
    assert.deepEqual(await checkFirewall(cfg(f)), { ok: true, missing: [] })
    await writeFile(f, '# 7310@192.168.0.0/16\n7310@192.168.0.0/16\n')
    const r = await checkFirewall(cfg(f, { preview_ports: { from: 7310, to: 7310 }, inbound: { cidrs: ['192.168.0.0/16'], anchor_file: f } }))
    assert.equal(r.ok, true)
  } finally { await tmp.cleanup() }
})

test('AC-054 网段不能被更大的网段字符串子串误判（10.20.0.0/24 vs 110.20.0.0/24）', async () => {
  const tmp = await makeTmp('fw')
  try {
    const f = join(tmp.dir, 'anchor')
    await writeFile(f, rule(7310, '110.20.0.0/24'))
    const r = await checkFirewall(cfg(f, { preview_ports: { from: 7310, to: 7310 }, inbound: { cidrs: ['10.20.0.0/24'], anchor_file: f } }))
    assert.deepEqual(r, { ok: false, missing: ['7310@10.20.0.0/24'] })
  } finally { await tmp.cleanup() }
})

test('AC-054 锚点文件读不到按未装处理：全部组合都缺', async () => {
  const tmp = await makeTmp('fw')
  try {
    const r = await checkFirewall(cfg(join(tmp.dir, 'absent')))
    assert.equal(r.ok, false)
    assert.equal(r.missing.length, 6)
    assert.ok(r.missing.includes('7310@192.168.0.0/16'))
  } finally { await tmp.cleanup() }
})
