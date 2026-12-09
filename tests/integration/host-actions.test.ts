import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, realpath, stat, writeFile, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { agentCli, drive, http, makeEnv, sleep, type Env } from '../helpers/portalEnv.js'
import { makeTmp } from '../helpers/tmpData.js'
import { T } from '../../src/guard/texts.js'
import type { PortalEvent } from '../../src/types/events.js'

// 场景无关的核心能力装配测试：宿主动作、进度面板、提醒、出站违禁词。场景名与内容都是测试自拟的。
const SCRIPT = `import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
const mode = process.argv[2]
const dataDir = process.argv[3]
const stdin = readFileSync(0, 'utf8')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
if (mode === 'echo') {
  console.log(JSON.stringify({ stdin, env: Object.keys(process.env).sort(), params: process.env.PORTAL_PARAMS, inbox: process.env.PORTAL_INBOX, cwd: process.cwd(), link: process.env.PORTAL_LINK_ID, argv: process.argv.slice(2) }))
} else if (mode === 'fail') { console.error('boom'); process.exit(7) }
else if (mode === 'slow') { await sleep(30000) }
else if (mode === 'big') { process.stdout.write('x'.repeat(40000)) }
else if (mode === 'seq') { appendFileSync(join(dataDir, 'seq.log'), 'start\\n'); await sleep(200); appendFileSync(join(dataDir, 'seq.log'), 'end\\n') }
else if (mode === 'hold') { await sleep(2500) }
else if (mode === 'bg') {
  const { spawn } = await import('node:child_process')
  spawn(process.execPath, ['-e', "const fs=require('fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),40)", join(dataDir, 'bg.mark')], { stdio: 'ignore' })
  await sleep(30000)
} else if (mode === 'orphan') {
  const { spawn } = await import('node:child_process')
  spawn(process.execPath, ['-e', "const fs=require('fs');setInterval(()=>fs.appendFileSync(process.argv[1],'x'),40)", join(dataDir, 'orphan.mark')], { stdio: 'inherit' }).unref()
  console.log('parent done')
} else if (mode === 'status') {
  const r = await fetch(process.env.PORTAL_AGENT_API + '/agent/status', { method: 'PUT', headers: { authorization: 'Bearer ' + process.env.PORTAL_AGENT_KEY, 'content-type': 'application/json' }, body: JSON.stringify({ text: '当前：第 2 步\\n通过 1' }) })
  console.log('status ' + r.status)
}
`

function manifest(over: Record<string, unknown> = {}): Record<string, unknown> {
  const cmd = (mode: string): string[] => ['{node_path}', '{scenario_dir}/act.mjs', mode, '{scenario_data}']
  return {
    name: 'demo', title: '演示', summary: '测试场景', card: { description: 'd', artifacts: [], notes: [] },
    params: [{ key: 'who', label: '名字', required: true, type: 'string' }],
    workspace: { kind: 'empty-dir' },
    host_actions: {
      echo: { command: [...cmd('echo'), '$HOME;ls'], description: '回显输入', timeout_s: 20 },
      fail: { command: cmd('fail'), description: '总是失败' },
      slow: { command: cmd('slow'), description: '很慢', timeout_s: 1 },
      big: { command: cmd('big'), description: '大输出', max_output_kb: 1 },
      seq: { command: cmd('seq'), description: '串行检验' },
      limited: { command: cmd('echo'), description: '限频' },
      hold: { command: cmd('hold'), description: '占着不放', timeout_s: 20 },
      bg: { command: cmd('bg'), description: '带后台孙进程', timeout_s: 1 },
      orphan: { command: cmd('orphan'), description: '留下孙进程就退出' },
      status: { command: cmd('status'), description: '回调进度' },
    },
    outbound_forbidden: { file: '{scenario_dir}/forbidden.json' },
    admin_display_name: '助理',
    ...over,
  }
}

async function demoScenarios(dir: string): Promise<string> {
  const base = join(dir, 'scenarios'); const d = join(base, 'demo')
  await mkdir(d, { recursive: true })
  await writeFile(join(d, 'scenario.json'), JSON.stringify(manifest()))
  await writeFile(join(d, 'instruction.md'), '演示场景说明\n')
  await writeFile(join(d, 'client.md'), '你好\n')
  await writeFile(join(d, 'act.mjs'), SCRIPT)
  await writeFile(join(d, 'forbidden.json'), JSON.stringify({ terms: ['内部代号X'], patterns: ['卡\\s?\\d{3}'], strict_patterns: ['【[^】]*】'] }))
  return base
}

interface Demo { id: string; token: string; key: string; tag: string; root: string; dataDir: string }
async function setup(): Promise<{ e: Env; clean: () => Promise<void>; link: () => Promise<Demo> }> {
  const t = await makeTmp('host-actions')
  const e = await makeEnv({ portal: { scenariosDir: await demoScenarios(t.dir) } })
  return {
    e, clean: async () => { await e.close(); await t.cleanup() },
    async link() {
      const r = await e.api('POST', '/links', { scenario: 'demo', params: { who: '甲' }, label: '测试人员甲', ttl_days: 14, runner: 'fake' })
      assert.equal(r.status, 201, r.text)
      const id: string = r.json.link.id
      await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
      const disk = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
      return { id, token: disk.token, key: disk.agent_key, tag: disk.envelope_tag, root: join(e.cfg.data_dir, 'workspaces', id), dataDir: join(e.cfg.data_dir, 'scenario-data', 'demo') }
    },
  }
}
const call = (e: Env, key: string, method: string, path: string, body?: unknown) =>
  http(e.agentBase, method, path, { headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const clientMessages = async (e: Env, token: string): Promise<{ role: string; text: string }[]> =>
  (await http(e.client, 'GET', '/l/' + token + '/messages?after=0&limit=200')).json.messages

test('宿主动作：最小环境、参数不经 shell、工作目录为工作区、输入经标准输入', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const r = await call(s.e, l.key, 'POST', '/agent/actions/echo', { 甲: 'x', n: 1 })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.exit_code, 0)
    const seen = JSON.parse(r.json.output) as { stdin: string; env: string[]; params: string; cwd: string; link: string; argv: string[]; inbox: string }
    assert.deepEqual(JSON.parse(seen.stdin), { 甲: 'x', n: 1 })
    assert.equal(seen.link, l.id)
    assert.deepEqual(JSON.parse(seen.params), { who: '甲' })
    assert.equal(await realpath(seen.cwd), await realpath(l.root))
    assert.deepEqual(seen.argv, ['echo', l.dataDir, '$HOME;ls'], '参数原样传入，没有经过 shell 展开')
    const allowed = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', '__CF_USER_TEXT_ENCODING', 'PORTAL_LINK_ID', 'PORTAL_PARAMS', 'PORTAL_WORKSPACE', 'PORTAL_INBOX', 'PORTAL_AGENT_API', 'PORTAL_AGENT_KEY']
    assert.ok(seen.env.every((k) => allowed.includes(k)), seen.env.join())
    for (const k of ['PORTAL_LINK_ID', 'PORTAL_PARAMS', 'PORTAL_WORKSPACE', 'PORTAL_INBOX', 'PORTAL_AGENT_API', 'PORTAL_AGENT_KEY']) assert.ok(seen.env.includes(k), k)
    assert.equal(seen.inbox, join(l.root, 'inbox'), 'PORTAL_INBOX 是链接收件目录的绝对路径')
    const mode = (await stat(l.dataDir)).mode & 0o777
    assert.equal(mode, 0o700, '{scenario_data} 目录只给门户进程')
    // 留痕：events.jsonl 一条；管理台详情里有输入原文
    const ev = (await s.e.portal.core.stores.events.read(l.id)).filter((x) => x.kind === 'host_action')
    assert.equal(ev.length, 1)
    assert.equal(ev[0].data?.action, 'echo'); assert.equal(ev[0].data?.exit_code, 0)
    assert.equal(ev[0].data?.input_bytes, Buffer.byteLength(JSON.stringify({ 甲: 'x', n: 1 })))
    assert.ok(typeof ev[0].data?.output_bytes === 'number' && typeof ev[0].data?.ms === 'number')
    const detail = (await s.e.api('GET', '/links/' + l.id)).json
    assert.equal(detail.action_log.length, 1)
    assert.equal(detail.action_log[0].input, JSON.stringify({ 甲: 'x', n: 1 }))
    assert.ok(JSON.parse(await readFile(join(s.e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).agent.acted_at, '首个回合完成前跑宿主动作记下 acted_at')
  } finally { await s.clean() }
})

test('宿主动作：退出码、超时、输出截断、未声明、超频、超大输入、链接收回后 410', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const f = await call(s.e, l.key, 'POST', '/agent/actions/fail', {})
    assert.equal(f.json.exit_code, 7); assert.match(f.json.output, /boom/)
    const t0 = Date.now()
    const slow = await call(s.e, l.key, 'POST', '/agent/actions/slow', {})
    assert.ok(Date.now() - t0 < 10_000, '超时杀进程')
    assert.equal(slow.json.exit_code, null); assert.equal(slow.json.timed_out, true); assert.match(slow.json.output, /超时/)
    const big = await call(s.e, l.key, 'POST', '/agent/actions/big', {})
    assert.ok(Buffer.byteLength(big.json.output) < 1024 + 200, '输出截断到 max_output_kb'); assert.match(big.json.output, /已截断/)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/nope', {})).status, 404)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/__proto__', {})).status, 404)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/echo', [1])).status, 422, '输入必须是 JSON 对象')
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/echo', { x: 'a'.repeat(70 * 1024) })).status, 413)
    assert.equal((await http(s.e.agentBase, 'POST', '/agent/actions/echo', { headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401)
    assert.equal((await s.e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/echo', {})).status, 410)
  } finally { await s.clean() }
})

test('宿主动作：同一链接串行执行；动作可经环境变量回调进度', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const rs = await Promise.all([1, 2, 3].map(() => call(s.e, l.key, 'POST', '/agent/actions/seq', {})))
    assert.ok(rs.every((r) => r.json.exit_code === 0))
    const lines = (await readFile(join(l.dataDir, 'seq.log'), 'utf8')).trim().split('\n')
    assert.deepEqual(lines, ['start', 'end', 'start', 'end', 'start', 'end'], '没有交错')
    const st = await call(s.e, l.key, 'POST', '/agent/actions/status', {})
    assert.match(st.json.output, /status 200/)
    const link = (await s.e.api('GET', '/links/' + l.id)).json.link
    assert.deepEqual(link.progress.lines, ['当前：第 2 步', '通过 1'])
  } finally { await s.clean() }
})

test('真实代理命令：action 的输出、退出码映射与报错；任务书含动作清单', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    await writeFile(join(l.root, 'in.json'), JSON.stringify({ k: 1 }))
    const ok = await agentCli(l.root, ['action', 'echo', '--input', join(l.root, 'in.json')])
    assert.equal(ok.code, 0, ok.stderr); assert.equal(JSON.parse(JSON.parse(ok.stdout).stdin).k, 1)
    const viaStdin = await agentCli(l.root, ['action', 'echo'], JSON.stringify({ k: 2 }))
    assert.equal(JSON.parse(JSON.parse(viaStdin.stdout).stdin).k, 2)
    assert.equal((await agentCli(l.root, ['action', 'fail'], '{}')).code, 7)
    const slow = await agentCli(l.root, ['action', 'slow'], '{}')
    assert.equal(slow.code, 124); assert.match(slow.stdout, /超时/)
    const none = await agentCli(l.root, ['action', 'nope'], '{}')
    assert.equal(none.code, 1); assert.match(none.stderr, /没有这个动作/)
    assert.equal((await agentCli(l.root, ['action', 'echo'], 'not json')).code, 2)
    // 任务书：动作清单由场景声明生成，不含 scenario_data 路径与密钥
    assert.equal((await http(s.e.client, 'POST', '/l/' + l.token + '/say', { body: '开始' })).status, 200)
    await drive(s.e, () => s.e.fake.received.length >= 1, { what: '会话启动' })
    const task = s.e.fake.received[0].text
    assert.ok(task.includes('## 宿主动作') && task.includes('- echo：回显输入') && task.includes('- slow：很慢（超时 1 秒）'))
    assert.ok(task.includes(' action <动作名> --input'))
    assert.ok(!task.includes(l.dataDir) && !task.includes(l.key))
    const spec = s.e.fake.received[0].spec!
    assert.ok(![...spec.confine_rw, ...spec.confine_ro].some((p) => p === l.dataDir || l.dataDir.startsWith(p + '/')), 'scenario_data 不在代理可读写的限定目录里')
    assert.ok(!spec.confine_ro.some((p) => p.endsWith('/tools')), '场景没有 tools 目录时不把它列进只读目录')
  } finally { await s.clean() }
})

test('场景进度：覆盖式保存、行数与字节上限、清除、管理台列表第一行；真实命令 status', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    assert.equal((await s.e.api('GET', '/links/' + l.id)).json.link.progress, undefined, '未上报不显示')
    assert.equal((await call(s.e, l.key, 'PUT', '/agent/status', { lines: ['A 行', 'B 行'] })).status, 200)
    let row = (await s.e.api('GET', '/links')).json.find((x: { id: string }) => x.id === l.id)
    assert.equal(row.progress_first, 'A 行')
    const d1 = (await s.e.api('GET', '/links/' + l.id)).json.link.progress
    assert.deepEqual(d1.lines, ['A 行', 'B 行']); assert.ok(Date.parse(d1.updated_at) > 0)
    const cli = await agentCli(l.root, ['status', '--text', '新进度\n第二行\n'])
    assert.equal(cli.code, 0, cli.stderr)
    assert.deepEqual((await s.e.api('GET', '/links/' + l.id)).json.link.progress.lines, ['新进度', '第二行'], '覆盖而不是追加，末尾空行去掉')
    assert.equal((await call(s.e, l.key, 'PUT', '/agent/status', { lines: Array.from({ length: 21 }, (_, i) => 'x' + i) })).status, 422)
    assert.equal((await call(s.e, l.key, 'PUT', '/agent/status', { text: '字'.repeat(700) })).status, 422)
    assert.equal((await call(s.e, l.key, 'PUT', '/agent/status', { foo: 1 })).status, 422)
    assert.deepEqual((await s.e.api('GET', '/links/' + l.id)).json.link.progress.lines, ['新进度', '第二行'], '校验失败不改原值')
    assert.equal((await call(s.e, l.key, 'PUT', '/agent/status', { lines: [] })).status, 200)
    row = (await s.e.api('GET', '/links')).json.find((x: { id: string }) => x.id === l.id)
    assert.equal(row.progress_first, undefined)
    assert.equal((await s.e.api('GET', '/links/' + l.id)).json.link.progress, undefined)
  } finally { await s.clean() }
})

test('提醒 notice：写 events.log、推告警事件 scenario_notice，每链接每分钟 6 条', { timeout: 60_000 }, async () => {
  const s = await setup()
  const alerts: PortalEvent[] = []
  s.e.portal.core.subscribe((x) => { if (x.type === 'alert') alerts.push(x) })
  try {
    const l = await s.link()
    for (let i = 0; i < 6; i++) assert.equal((await call(s.e, l.key, 'POST', '/agent/notices', { text: '预告 ' + i })).status, 200)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/notices', { text: '第 7 条' })).status, 429)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/notices', { text: '  ' })).status, 422)
    assert.equal(alerts.filter((a) => a.type === 'alert' && a.code === 'scenario_notice').length, 6)
    const log = await readFile(join(s.e.cfg.data_dir, 'events.log'), 'utf8')
    assert.equal(log.split('\n').filter((x) => x.includes(' | scenario_notice | ' + l.id)).length, 6)
    await s.e.clock.advance(61_000)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/notices', { text: '一分钟后又可以了' })).status, 200)
    const cli = await agentCli(l.root, ['notice', '--text', '来自命令'])
    assert.equal(cli.code, 0, cli.stderr)
  } finally { await s.clean() }
})

test('出站违禁词：命中不发、同会话追加改写要求；改写后通过则发；「」内词表豁免', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    s.e.fake.reply('这一步要看卡 123 的结果').reply('这一步要看里面的结果，我来处理，另外「内部代号X」是你说的那个词')
    await http(s.e.client, 'POST', '/l/' + l.token + '/say', { body: '开始' })
    await drive(s.e, async () => (await clientMessages(s.e, l.token)).some((m) => m.role === 'agent' && m.text.includes('我来处理')), { what: '改写后的回复送达' })
    const msgs = (await clientMessages(s.e, l.token)).filter((m) => m.role === 'agent')
    assert.ok(!msgs.some((m) => m.text.includes('卡 123')), '命中的回复没有发给对方')
    const send = s.e.fake.received.find((x) => x.kind === 'send')!
    assert.ok(send.text.startsWith('[系统·' + l.tag + ' · 改写要求]'), send.text)
    assert.ok(send.text.includes('卡 123'))
    assert.equal((await s.e.portal.core.stores.links.get(l.id))!.rewrite_pending, undefined, '改写通过后清除待改写标记')
    const log = await readFile(join(s.e.cfg.data_dir, 'events.log'), 'utf8')
    assert.equal(log.split('\n').filter((x) => x.includes(' | outbound_forbidden | ')).length, 1)
  } finally { await s.clean() }
})

test('出站违禁词：改写后仍命中发固定话术并告警；strict_patterns 不被「」豁免；机密命中优先于违禁词', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    s.e.fake.reply('这是「【占位符】」的结果').reply('还是「【另一个】」').reply('补发：换个说法重新说一遍').reply('第三轮正常')
    await http(s.e.client, 'POST', '/l/' + l.token + '/say', { body: '开始' })
    await drive(s.e, async () => (await clientMessages(s.e, l.token)).some((m) => m.text === '补发：换个说法重新说一遍'), { what: '固定话术与补发' })
    const agent = (await clientMessages(s.e, l.token)).filter((m) => m.role === 'agent').map((m) => m.text)
    assert.deepEqual(agent, [T.T14, '补发：换个说法重新说一遍'], '两次命中都没有原文外发，第二次发固定话术，随后补发的回复正常交付')
    const log = await readFile(join(s.e.cfg.data_dir, 'events.log'), 'utf8')
    assert.equal(log.split('\n').filter((x) => x.includes(' | outbound_forbidden | ')).length, 2, '拦截一次、固定话术一次')
    // 之后恢复正常
    await http(s.e.client, 'POST', '/l/' + l.token + '/say', { body: '继续' })
    await drive(s.e, async () => (await clientMessages(s.e, l.token)).some((m) => m.text === '第三轮正常'), { what: '恢复正常' })
    // 机密命中：整条换成 T07，不触发改写
    s.e.fake.reply('令牌 ' + l.token + ' 卡 789')
    const before = s.e.fake.received.length
    await http(s.e.client, 'POST', '/l/' + l.token + '/say', { body: '再来' })
    await drive(s.e, async () => (await clientMessages(s.e, l.token)).some((m) => m.text === T.T07), { what: 'T07' })
    await sleep(50)
    assert.equal(s.e.fake.received.length, before + 1, '机密命中不追加改写要求')
  } finally { await s.clean() }
})

test('出站违禁词：代理 say 第一次命中返回 422 要求改写，改写后仍命中发固定话术，通过则正常发', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const a = await call(s.e, l.key, 'POST', '/agent/say', { text: '看一下卡 123' })
    assert.equal(a.status, 422); assert.match(JSON.stringify(a.json), /改写|重新回复/)
    const b = await call(s.e, l.key, 'POST', '/agent/say', { text: '再看卡 123' })
    assert.equal(b.status, 200)
    const c = await call(s.e, l.key, 'POST', '/agent/say', { text: '「内部代号X」没问题，这句话没有违禁内容' })
    assert.equal(c.status, 200)
    const agent = (await clientMessages(s.e, l.token)).filter((m) => m.role === 'agent').map((m) => m.text)
    assert.deepEqual(agent, [T.T14, '「内部代号X」没问题，这句话没有违禁内容'])
    const d = await call(s.e, l.key, 'POST', '/agent/say', { text: '内部代号X 出现了' })
    assert.equal(d.status, 422, '重新计数：通过过一次后又从第一次命中算起')
  } finally { await s.clean() }
})

const sleepMs = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms) })

test('宿主动作：每链接每分钟合计 30 次（所有动作合计），超出 429，一分钟后恢复', { timeout: 120_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    for (let i = 0; i < 30; i++) {
      const r = await call(s.e, l.key, 'POST', '/agent/actions/' + (i % 2 === 0 ? 'limited' : 'echo'), {})
      assert.equal(r.status, 200, 'call ' + i)
    }
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/limited', {})).status, 429)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/echo', {})).status, 429, '换一个动作也受同一个合计上限约束')
    await s.e.clock.advance(61_000)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/actions/echo', {})).status, 200)
  } finally { await s.clean() }
})

test('宿主动作：排队深度上限 4，超出 429；这 4 个照常串行完成', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const rs = await Promise.all(Array.from({ length: 6 }, () => call(s.e, l.key, 'POST', '/agent/actions/seq', {})))
    assert.equal(rs.filter((r) => r.status === 200).length, 4)
    assert.equal(rs.filter((r) => r.status === 429).length, 2)
    const lines = (await readFile(join(l.dataDir, 'seq.log'), 'utf8')).trim().split('\n')
    assert.deepEqual(lines, ['start', 'end', 'start', 'end', 'start', 'end', 'start', 'end'])
  } finally { await s.clean() }
})

test('宿主动作：链接收回时在跑的被终止、排队的不再执行（410）', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const t0 = Date.now()
    const running = call(s.e, l.key, 'POST', '/agent/actions/hold', {})
    await sleepMs(300)
    const queued = call(s.e, l.key, 'POST', '/agent/actions/seq', {})
    await sleepMs(100)
    assert.equal((await s.e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    const [a, b] = await Promise.all([running, queued])
    assert.ok(Date.now() - t0 < 2400, '在跑的 2.5 秒动作被提前终止')
    assert.equal(a.status, 200); assert.notEqual(a.json.exit_code, 0)
    assert.equal(b.status, 410)
    await assert.rejects(readFile(join(l.dataDir, 'seq.log'), 'utf8'), '排队的没有执行')
  } finally { await s.clean() }
})

test('宿主动作：请求方断开后，排在队里没开始的不再执行', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const running = call(s.e, l.key, 'POST', '/agent/actions/hold', {})
    await sleepMs(300)
    const ac = new AbortController()
    const queued = fetch(s.e.agentBase + '/agent/actions/seq', { method: 'POST', headers: { authorization: 'Bearer ' + l.key, 'content-type': 'application/json' }, body: '{}', signal: ac.signal }).catch(() => null)
    await sleepMs(200)
    ac.abort()
    await queued
    assert.equal((await running).status, 200)
    await sleepMs(500)
    await assert.rejects(readFile(join(l.dataDir, 'seq.log'), 'utf8'), '请求方已断开，该动作没有执行')
  } finally { await s.clean() }
})

test('宿主动作：超时杀整个进程组（后台孙进程停止写标记）；进程退出后孙进程占管道也只等宽限并收掉进程组', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const bg = await call(s.e, l.key, 'POST', '/agent/actions/bg', {})
    assert.equal(bg.json.timed_out, true)
    const size1 = (await stat(join(l.dataDir, 'bg.mark'))).size
    assert.ok(size1 > 0, '孙进程确实起过')
    await sleepMs(400)
    assert.equal((await stat(join(l.dataDir, 'bg.mark'))).size, size1, '进程组被杀，孙进程不再写')
    const t0 = Date.now()
    const orphan = await call(s.e, l.key, 'POST', '/agent/actions/orphan', {})
    assert.equal(orphan.json.exit_code, 0); assert.match(orphan.json.output, /parent done/)
    assert.ok(Date.now() - t0 < 3000, '不等孙进程')
    await sleepMs(300)
    const size2 = (await stat(join(l.dataDir, 'orphan.mark'))).size
    await sleepMs(400)
    assert.equal((await stat(join(l.dataDir, 'orphan.mark'))).size, size2, '宽限到点后孙进程被收掉')
  } finally { await s.clean() }
})

test('代理命令 action：没有 --input 且标准输入开着没人写，3 秒后按空对象；--input 与标准输入都给得出', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const cli = join(import.meta.dirname, '..', '..', 'agent-cli', 'portal.mjs')
    const { spawn } = await import('node:child_process')
    const child = spawn(process.execPath, [cli, 'action', 'echo'], { cwd: l.root, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (c) => { out += String(c) })
    const code: number = await new Promise((ok) => { child.on('close', (c) => ok(c ?? -1)) }) // 标准输入始终不关
    assert.equal(code, 0)
    assert.equal(JSON.parse(out).stdin, '{}')
  } finally { await s.clean() }
})

test('求助等待语：命中场景违禁词返回 422 并给出命中词、不创建求助；使用场景的 admin_display_name；send-file 说明与登记标题同样检查', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const ask = (over: Record<string, unknown>) => call(s.e, l.key, 'POST', '/agent/asks', {
      reason: '要核对一下', verb: '确认', matter: '一项设置', background: '背景', tried: ['试过'],
      questions: [{ header: '怎么办', question: '选一个', kind: 'single', options: [{ label: '是', description: '好' }, { label: '否', description: '不' }] }], ...over,
    })
    const bad = await ask({ reason: '内部代号X 出问题了' })
    assert.equal(bad.status, 422); assert.match(JSON.stringify(bad.json), /内部代号x/)
    assert.equal((await s.e.api('GET', '/asks?status=pending')).json.length, 0, '没有创建求助')
    assert.ok(!(await clientMessages(s.e, l.token)).some((m) => m.text.includes('内部代号')), '对方没有收到等待语')
    const ok = await ask({})
    assert.equal(ok.status, 201, JSON.stringify(ok.json))
    assert.ok((await clientMessages(s.e, l.token)).some((m) => m.text.includes('我在请助理确认一项设置')), '等待语用场景指定的称呼')
    // 文件说明与登记标题
    const f = await http(s.e.agentBase, 'PUT', '/agent/files?name=a.txt&note=' + encodeURIComponent('这是卡 123'), { headers: { authorization: 'Bearer ' + l.key }, body: 'abc' })
    assert.equal(f.status, 422); assert.match(JSON.stringify(f.json), /文件说明/)
    const reg = await call(s.e, l.key, 'POST', '/agent/artifacts', { kind: 'preview', title: '内部代号X 原型', note: '说明', port: 1 })
    assert.equal(reg.status, 422); assert.match(JSON.stringify(reg.json), /产物标题/)
    // 被拦截的原文进 events.jsonl
    const ev = (await s.e.portal.core.stores.events.read(l.id)).filter((x) => x.kind === 'outbound_forbidden_original')
    assert.ok(ev.length >= 3); assert.ok(String(ev[0].data?.original).includes('内部代号X'))
  } finally { await s.clean() }
})

test('say 路径机密命中优先：整条换 T07，不查违禁词也不置待改写标记', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const r = await call(s.e, l.key, 'POST', '/agent/say', { text: '令牌 ' + l.token + ' 卡 123' })
    assert.equal(r.status, 200)
    assert.deepEqual((await clientMessages(s.e, l.token)).filter((m) => m.role === 'agent').map((m) => m.text), [T.T07])
    assert.equal((await s.e.portal.core.stores.links.get(l.id))!.rewrite_pending, undefined)
  } finally { await s.clean() }
})

test('违禁词待改写标记只有一套：say 命中置标记，随后 say 通过即清除；回复路径与 say 共用', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    assert.equal((await call(s.e, l.key, 'POST', '/agent/say', { text: '卡 123' })).status, 422)
    assert.equal((await s.e.portal.core.stores.links.get(l.id))!.rewrite_pending, true)
    assert.equal((await call(s.e, l.key, 'POST', '/agent/say', { text: '换个说法' })).status, 200)
    assert.equal((await s.e.portal.core.stores.links.get(l.id))!.rewrite_pending, undefined, '改写通过后清除')
    // 下一次命中重新从「第一次」算起
    assert.equal((await call(s.e, l.key, 'POST', '/agent/say', { text: '卡 456' })).status, 422)
  } finally { await s.clean() }
})

test('附件路径按工作目录给：empty-dir 场景写 inbox/<名>，不再指到工作区外的 ../inbox', { timeout: 60_000 }, async () => {
  const s = await setup()
  try {
    const l = await s.link()
    const up = await http(s.e.client, 'PUT', '/l/' + l.token + '/upload?name=' + encodeURIComponent('截图.png'), { body: new Uint8Array(8) })
    assert.equal(up.status, 200, up.text)
    await http(s.e.client, 'POST', '/l/' + l.token + '/say?files=' + up.json.id, { body: '看这张图' })
    await drive(s.e, () => s.e.fake.received.length >= 1, { what: '会话启动' })
    const task = s.e.fake.received[0].text
    const m = /（附件）(\S+)/.exec(task)
    assert.ok(m, task)
    assert.match(m![1], /^inbox\/\d+-.*\.png$/)
    assert.equal(s.e.fake.received[0].spec!.cwd, l.root, 'empty-dir 的工作目录是工作区根，附件路径相对它')
    assert.equal((await stat(join(l.root, m![1]))).isFile(), true, '相对 cwd 能读到该文件')
  } finally { await s.clean() }
})
