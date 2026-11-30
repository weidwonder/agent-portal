import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { drive, http, makeEnv, sleep, type Env } from '../helpers/portalEnv.js'
import { makeTmp } from '../helpers/tmpData.js'
import { T } from '../../src/guard/texts.js'

// 改写要求与补发要求单独成回合：改写期间到达的消息不被吞，T14 之后对话不停住。场景名与内容为测试自拟。
async function demoScenarios(dir: string): Promise<string> {
  const base = join(dir, 'scenarios'); const d = join(base, 'demo')
  await mkdir(d, { recursive: true })
  await writeFile(join(d, 'scenario.json'), JSON.stringify({
    name: 'demo', title: '演示', summary: '测试场景', card: { description: 'd', artifacts: [], notes: [] },
    params: [{ key: 'who', label: '名字', required: true, type: 'string' }],
    workspace: { kind: 'empty-dir' },
    outbound_forbidden: { file: '{scenario_dir}/forbidden.json' },
  }))
  await writeFile(join(d, 'instruction.md'), '演示场景说明\n')
  await writeFile(join(d, 'client.md'), '你好\n')
  await writeFile(join(d, 'forbidden.json'), JSON.stringify({ terms: ['内部代号X'], patterns: ['卡\\s?\\d{3}'], strict_patterns: [] }))
  return base
}

async function setup(): Promise<{ e: Env; clean: () => Promise<void>; token: string; id: string; tag: string }> {
  const t = await makeTmp('rewrite-batch')
  const e = await makeEnv({ portal: { scenariosDir: await demoScenarios(t.dir) } })
  const r = await e.api('POST', '/links', { scenario: 'demo', params: { who: '甲' }, label: '测试人员甲', ttl_days: 14, runner: 'fake' })
  assert.equal(r.status, 201, r.text)
  const id: string = r.json.link.id
  await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
  const disk = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
  return { e, clean: async () => { await e.close(); await t.cleanup() }, token: disk.token, id, tag: disk.envelope_tag }
}
const clientSay = (e: Env, token: string, body: string) => http(e.client, 'POST', '/l/' + token + '/say', { body })
const agentTexts = async (e: Env, token: string): Promise<string[]> =>
  ((await http(e.client, 'GET', '/l/' + token + '/messages?after=0&limit=200')).json.messages as { role: string; text: string }[]).filter((m) => m.role === 'agent').map((m) => m.text)
const forbiddenAlerts = async (e: Env): Promise<number> =>
  (await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8')).split('\n').filter((x) => x.includes(' | outbound_forbidden | ')).length

test('改写要求单独成回合：改写期间到达的管理员插话与对方消息留在队列，改写回合之后各自得到回复', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    s.e.fake.reply('这一步要看卡 123 的结果', { afterMs: 5000 }).reply('换个说法：看这一步的结果').reply('收到管理员的话，已处理')
    await clientSay(s.e, s.token, '开始')
    await sleep(100)
    assert.equal((await s.e.api('POST', '/links/' + s.id + '/say', { text: '管理员插一句：请改用表格' })).status, 200)
    await clientSay(s.e, s.token, '对方又补了一句')
    await drive(s.e, async () => (await agentTexts(s.e, s.token)).includes('收到管理员的话，已处理'), { what: '管理员插话得到处理' })
    const sends = s.e.fake.received.filter((x) => x.kind === 'send')
    assert.equal(sends.length, 2, sends.map((x) => x.text).join('\n---\n'))
    assert.ok(sends[0].text.startsWith('[系统·' + s.tag + ' · 改写要求]'), sends[0].text)
    assert.ok(!sends[0].text.includes('管理员插一句') && !sends[0].text.includes('对方又补了一句'), '改写回合只发改写要求')
    assert.ok(sends[1].text.includes('管理员插一句') && sends[1].text.includes('对方又补了一句'), '其余条目在下一回合发出')
    const texts = await agentTexts(s.e, s.token)
    assert.deepEqual(texts.filter((x) => !x.includes('欢迎')).slice(-2), ['换个说法：看这一步的结果', '收到管理员的话，已处理'])
    const q = await s.e.portal.core.stores.queue.read(s.id)
    assert.ok(q.every((i) => i.status === 'done'), '没有条目悬空')
  } finally { await s.clean() }
})

test('T14 之后自动补发一次：补发干净则正常交付', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    s.e.fake.reply('这一步要看卡 123 的结果').reply('还是卡 456').reply('换一种说法：这一步已经完成')
    await clientSay(s.e, s.token, '开始')
    await drive(s.e, async () => (await agentTexts(s.e, s.token)).includes('换一种说法：这一步已经完成'), { what: '补发交付' })
    assert.deepEqual(await agentTexts(s.e, s.token), [T.T14, '换一种说法：这一步已经完成'])
    const sends = s.e.fake.received.filter((x) => x.kind === 'send')
    assert.equal(sends.length, 2)
    assert.ok(sends[1].text.startsWith('[系统·' + s.tag + ' · 补发要求]'), sends[1].text)
    assert.ok(sends[1].text.includes('卡 456'))
    assert.equal(await forbiddenAlerts(s.e), 2, '改写一次、T14 一次')
  } finally { await s.clean() }
})

test('补发仍命中：不发第二条 T14、不交付、写人工处理告警，也不再补发', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    s.e.fake.reply('这一步要看卡 123 的结果').reply('还是卡 456').reply('又是卡 789').reply('不应被取用')
    await clientSay(s.e, s.token, '开始')
    await drive(s.e, async () => (await forbiddenAlerts(s.e)) >= 3, { what: '人工处理告警' })
    for (let i = 0; i < 20; i++) { await s.e.clock.advance(1000); await sleep(15) }
    assert.deepEqual(await agentTexts(s.e, s.token), [T.T14], '对方只收到一条 T14')
    assert.equal(s.e.fake.received.filter((x) => x.kind === 'send').length, 2, '不再补发')
    const log = await readFile(join(s.e.cfg.data_dir, 'events.log'), 'utf8')
    assert.match(log, /人工处理/)
    const q = await s.e.portal.core.stores.queue.read(s.id)
    assert.ok(q.every((i) => i.status === 'done'))
  } finally { await s.clean() }
})

test('接管等待期间回合收尾追加的改写要求已过期：不折叠进交还同步，直接完成', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    s.e.fake.reply('这一步要看卡 123 的结果', { afterMs: 5000 })
    await clientSay(s.e, s.token, '开始')
    await sleep(100)
    assert.equal((await s.e.api('POST', '/links/' + s.id + '/takeover', {})).status, 200)
    // 转 manual 与处置待发条目在同一次回合收尾里先后发生：等两步都完成再断言，免得读到中间状态
    await drive(s.e, async () => (await s.e.portal.core.stores.links.get(s.id))!.mode === 'manual'
      && (await s.e.portal.core.stores.queue.read(s.id)).some((i) => i.solo && i.status !== 'pending'), { what: '转人工接管并处置改写要求' })
    const q = await s.e.portal.core.stores.queue.read(s.id)
    const solo = q.filter((i) => i.solo)
    assert.equal(solo.length, 1)
    assert.equal(solo[0].status, 'done', '改写要求不留到交还之后')
    assert.ok(!q.some((i) => i.solo && i.status === 'folded'))
  } finally { await s.clean() }
})
