import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { drive, http, makeEnv, newLink } from '../helpers/portalEnv.js'

test('FR-033 任务书里渲染后的命令入口只含一次 node 路径，可直接作为命令前缀', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    e.fake.reply('好')
    await http(e.client, 'POST', l.base + '/say', { body: '开始' })
    await drive(e, () => e.fake.received.length === 1, { what: '起会话' })
    const text = e.fake.received[0].text
    const cli = e.portal.core.nodePath + ' ' + join(e.portal.core.repoRoot, 'agent-cli', 'portal.mjs')
    assert.ok(text.includes('命令入口：`' + cli + ' <子命令>`'), '通用说明里的命令入口 = {agent_cli} 的展开结果')
    assert.ok(!text.includes('node ' + e.portal.core.nodePath), '不出现 node 重复')
    assert.ok(!/node\s+\S*node\b/.test(text), 'node 后不再跟 node 可执行文件')
  } finally { await e.close() }
})

test('FR-019 prd 的对方说明与通用说明不冲突：批注提醒只由通用说明规定', async () => {
  const client = await readFile(join(import.meta.dirname, '..', '..', 'scenarios', 'prd', 'client.md'), 'utf8')
  assert.ok(!client.includes('不需要他再另外告诉你'))
  const preamble = await readFile(join(import.meta.dirname, '..', '..', 'core-text', 'preamble.md'), 'utf8')
  assert.ok(preamble.includes('若有批注请告诉我'))
})
