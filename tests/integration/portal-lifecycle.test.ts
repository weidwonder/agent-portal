import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { T } from '../../src/guard/texts.js'
import type { PortalEvent } from '../../src/types/events.js'
import { DwcStub } from '../helpers/dwcStub.js'
import { drive, http, makeEnv, newLink, sleep, type Env, type NewLink } from '../helpers/portalEnv.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)
const disk = async (e: Env, id: string): Promise<any> => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
const say = (e: Env, l: NewLink, text: string) => http(e.client, 'POST', l.base + '/say', { body: text })
const replies = async (e: Env, l: NewLink): Promise<string[]> => (await http(e.client, 'GET', l.base + '/messages?after=0&limit=200')).json.messages.map((m: { text: string }) => m.text)

test('AC-033 / AC-060 到期、延期、收回、撤销与清理：延期有累计上限；恢复后原会话续聊（send 而非 start）', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { ttl_days: 30 })
    e.fake.reply('第一次')
    await say(e, l, '开始')
    await drive(e, async () => (await replies(e, l)).includes('第一次'), { what: '首回合' })
    assert.deepEqual(e.fake.received.map((r) => r.kind), ['start'])
    const session = (await disk(e, l.id)).agent.session_name
    // 延期：从较晚者起算；累计超过上限被拒
    const exp0 = Date.parse((await disk(e, l.id)).expires_at)
    assert.equal((await e.api('POST', '/links/' + l.id + '/extend', { days: 7 })).status, 200)
    assert.equal(Date.parse((await disk(e, l.id)).expires_at) - exp0, 7 * 86_400_000)
    assert.equal((await e.api('POST', '/links/' + l.id + '/extend', { days: 60 })).status, 409, '累计超过 90 天')
    // 到期：会话 stop、410、工作区保留
    await e.portal.core.stores.links.update(l.id, (x) => { x.expires_at = new Date(e.clock.now().getTime() - 1000).toISOString() })
    await drive(e, async () => (await disk(e, l.id)).status === 'expired', { stepMs: 60_000, what: '到期' })
    assert.equal((await e.fake.poll({ kind: 'fake', name: session })).state, 'gone')
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 410)
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).text, T.T03)
    assert.ok(await exists(join(l.root, 'repo')))
    assert.equal((await e.api('POST', '/links/' + l.id + '/restore')).status, 409, '过期链接用延期，不用撤销收回')
    // 延期恢复：从现在起算，下一条消息触发原会话续聊（会话名不变）
    assert.equal((await e.api('POST', '/links/' + l.id + '/extend', { days: 7 })).status, 200)
    assert.equal((await disk(e, l.id)).status, 'active')
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 200)
    // 收回立即生效；保留期内可撤销；清理后不可恢复
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 410)
    assert.equal((await e.api('POST', '/links/' + l.id + '/extend', { days: 7 })).status, 409, '收回的链接不能延期')
    assert.equal((await e.api('POST', '/links/' + l.id + '/restore')).status, 200)
    assert.equal((await disk(e, l.id)).status, 'active')
    e.fake.reply('续聊回复')
    await say(e, l, '隔天回来')
    await drive(e, async () => (await replies(e, l)).includes('续聊回复'), { what: '续聊' })
    assert.deepEqual(e.fake.received.map((r) => r.kind), ['start', 'send'], '原会话续聊，没有新起会话')
    assert.equal((await disk(e, l.id)).agent.session_name, session)
    assert.equal((await disk(e, l.id)).agent.resumes, 1)
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    await e.portal.core.stores.links.update(l.id, (x) => { x.cleanup_at = new Date(e.clock.now().getTime() - 1000).toISOString() })
    await drive(e, async () => (await disk(e, l.id)).status === 'cleaned', { stepMs: 60_000, what: '清理' })
    assert.equal((await e.api('POST', '/links/' + l.id + '/restore')).status, 409)
    assert.ok(!(await exists(l.root)))
    const log = await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8')
    assert.match(log, /expired/)
  } finally { await e.close() }
})

test('AC-048 用量暂停：超限暂停并建系统求助；对方发话得 T09；「恢复」后上限翻倍并继续调度', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { limits: { daily_turns: 1 } })
    e.fake.reply('唯一一回合')
    await say(e, l, '第一句')
    await drive(e, async () => (await disk(e, l.id)).paused !== undefined, { what: '暂停' })
    const d = (await e.api('GET', '/links/' + l.id)).json
    assert.equal(d.display_status, 'help'); assert.equal(d.link.paused.reason, 'daily_turns'); assert.equal(d.actions.unpause, true)
    const ask = (await e.api('GET', '/asks?status=pending')).json[0]
    assert.equal(ask.origin, 'system'); assert.deepEqual(ask.system_action, { kind: 'usage_pause', link_id: l.id, limit: 'daily_turns' })
    await say(e, l, '第二句'); await say(e, l, '第三句')
    assert.equal((await replies(e, l)).filter((t) => t === T.T09).length, 1, 'T09 只回一次')
    assert.equal(e.fake.received.length, 1, '暂停期间不起新回合')
    e.fake.reply('恢复后的回合')
    assert.equal((await e.api('POST', '/links/' + l.id + '/unpause')).status, 200)
    assert.equal((await disk(e, l.id)).limits.daily_turns, 2, '该项上限翻倍')
    await drive(e, async () => (await replies(e, l)).includes('恢复后的回合'), { what: '恢复调度' })
    assert.ok(e.fake.received[1].text.includes('第二句') && e.fake.received[1].text.includes('第三句'), '暂停期间的话合并发出')
    // 翻倍后的上限（2）在第二个回合结束时又到了：再次暂停，不是遗漏
    await drive(e, async () => (await disk(e, l.id)).paused !== undefined, { what: '再次暂停' })
  } finally { await e.close() }
})

test('AC-048 答「保持暂停」后链接仍暂停，详情页「恢复」随时可用（不依赖已结束的求助）', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { limits: { daily_turns: 1 } })
    e.fake.reply('唯一一回合')
    await say(e, l, '第一句')
    await drive(e, async () => (await disk(e, l.id)).paused !== undefined, { what: '暂停' })
    const ask = (await e.api('GET', '/asks?status=pending')).json[0]
    const keep = await e.api('POST', '/asks/' + ask.id + '/answer', { answers: [{ index: 0, selected: ['保持暂停'] }] })
    assert.equal(keep.status, 200)
    assert.ok((await disk(e, l.id)).paused, '保持暂停后仍暂停')
    e.fake.reply('恢复后')
    const un = await e.api('POST', '/links/' + l.id + '/unpause')
    assert.equal(un.status, 200, un.text)
    const after = await disk(e, l.id)
    assert.equal(after.paused, undefined); assert.equal(after.limits.daily_turns, 2)
    assert.equal((await e.api('GET', '/links/' + l.id)).json.actions.unpause, false)
  } finally { await e.close() }
})

test('AC-037 并发上限：超出的首条消息排队收 T08，名额空出后自动开始', async () => {
  const e = await makeEnv({ config: { limits: { max_active_turns: 1 } } })
  try {
    const a = await newLink(e); const b = await newLink(e, { label: '乙' })
    e.fake.reply('甲的回复', { afterMs: 30_000 }).reply('乙的回复')
    await say(e, a, '甲先说')
    await drive(e, () => e.fake.received.length === 1, { what: '甲起会话' })
    await say(e, b, '乙后说')
    await drive(e, async () => (await replies(e, b)).includes(T.T08), { what: '乙收到排队语' })
    assert.equal(e.fake.received.length, 1)
    await drive(e, async () => (await replies(e, b)).includes('乙的回复'), { stepMs: 5_000, what: '名额空出' })
    assert.equal((await replies(e, a)).includes('甲的回复'), true)
  } finally { await e.close() }
})

test('AC-030 自测链接：需配置允许；不返回给对方的话；只接受本机来源；无限定启动且不带入站放行；红条事件', async () => {
  const off = await makeEnv()
  try {
    const r = await off.api('POST', '/links', { scenario: 'prd', params: { project: 'Proj', branch: 'main' }, label: '自测', ttl_days: 1, runner: 'fake', self_test: true })
    assert.equal(r.status, 422); assert.match(r.json.errors.join(), /allow_unconfined/)
    assert.equal((await off.api('GET', '/me')).json.allow_unconfined, false)
  } finally { await off.close() }
  const e = await makeEnv({ config: { allow_unconfined: true } })
  const events: PortalEvent[] = []
  e.portal.core.subscribe((x) => events.push(x))
  try {
    assert.deepEqual((await e.api('GET', '/me')).json, { ok: true, admin_name: '小王', allow_unconfined: true, claude_enabled: false })
    const l = await newLink(e, { self_test: true, label: '自测' })
    assert.equal(l.link.self_test, true)
    const created = (await e.api('GET', '/links/' + l.id)).json
    assert.equal(created.link.self_test, true)
    assert.ok(events.some((x) => x.type === 'selftest_banner' && x.on))
    assert.deepEqual(await e.portal.client.resolve(l.token, '10.1.1.1'), { error: 403, self_test: true })
    const r = await http(e.client, 'GET', l.base + '/messages')
    assert.equal(r.status, 200, '本机来源可用')
    await say(e, l, '自测一下')
    await drive(e, () => e.fake.received.length === 1, { what: '启动' })
    const spec = e.fake.received[0].spec!
    assert.equal(spec.unconfined, true); assert.deepEqual(spec.allow_inbound, [])
    assert.ok(e.fake.received[0].text.includes('127.0.0.0/8'), '预览工具放行本机来源')
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    assert.ok(events.some((x) => x.type === 'selftest_banner' && !x.on))
  } finally { await e.close() }
})

test('AC-029 放行未装入：起会话被拒即停在 runner_failed、置端口池未装并禁止建链接；对方收 T12', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    e.fake.refuseInbound()
    await say(e, l, '你好')
    await drive(e, async () => (await disk(e, l.id)).agent.runner_failed === true, { what: 'runner_failed' })
    assert.equal(e.portal.core.portPool().ready, false)
    assert.deepEqual(await replies(e, l), [T.T12])
    const blocked = await e.api('POST', '/links', { scenario: 'prd', params: { project: 'Proj', branch: 'main' }, label: '乙', ttl_days: 7, runner: 'fake' })
    assert.equal(blocked.status, 409); assert.match(blocked.json.message, /dwc install --system/)
    const d = (await e.api('GET', '/links/' + l.id)).json
    assert.equal(d.actions.retry_prepare, true); assert.equal(d.session.runner_failed, true)
    // 管理员装好后重载恢复；重试起会话，原消息仍在队列里被发出
    assert.equal((await e.portal.reload()).ok, true)
    assert.equal(e.portal.core.portPool().ready, true)
    e.fake.reply('重试成功')
    assert.equal((await e.api('POST', '/links/' + l.id + '/retry-prepare')).status, 200)
    await drive(e, async () => (await replies(e, l)).includes('重试成功'), { what: '重试后回复' })
    assert.ok(e.fake.received[0].text.includes('你好'))
  } finally { await e.close() }
})

test('AC-028 / AC-056 dwc 运行器经装配启动：选座、限定参数与入站放行齐全；续聊不带限定；收回时 stop', async () => {
  const stub = new DwcStub()
  const e = await makeEnv({ config: { runner: { default: 'dwc', dwc: { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats: ['2nd', 'seatA'] }, claude: { enabled: false, command: 'claude' } } }, portal: { exec: (argv, o) => (argv[1] === 'quota' ? stub.exec(['dwc', 'sub', 'quota'], o) : stub.exec(argv, o)) } })
  try {
    const l = await newLink(e, { runner: 'dwc' })
    await say(e, l, '开始')
    await drive(e, () => stub.callsOf('run').filter((c) => !c.includes('--help')).length === 1, { what: 'dwc run' })
    const run = stub.callsOf('run').find((c) => !c.includes('--help'))!
    const flag = (name: string): string[] => run.flatMap((a, i) => (a === name ? [run[i + 1]] : []))
    assert.deepEqual(flag('--seat'), ['seatA'], '优先池里取 5 小时与周剩余都足够的席位')
    assert.deepEqual(flag('--model'), ['sonnet'])
    assert.deepEqual(flag('--cwd'), [join(l.root, 'repo')])
    assert.deepEqual(flag('--confine-rw'), [l.root])
    assert.ok(flag('--confine-ro').includes(e.cfg.skills_dir) && flag('--confine-ro').some((p) => p.endsWith('/agent-cli')) && flag('--confine-ro').some((p) => p.endsWith('/scenarios/prd/tools')))
    assert.deepEqual(flag('--append-system-prompt-file'), [join(e.cfg.data_dir, 'guard', 'guard.md')])
    assert.deepEqual(flag('--global-instructions'), [join(e.cfg.data_dir, 'guard', 'global.md')])
    assert.deepEqual(flag('--allow-inbound').sort(), e.cfg.inbound.cidrs.map((c) => l.port + '@' + c).sort())
    assert.equal((await disk(e, l.id)).seat, 'seatA')
    stub.scriptReply('dwc 的回复'); stub.finishTurn()
    await drive(e, async () => (await replies(e, l)).includes('dwc 的回复'), { what: '回复' })
    assert.equal((await disk(e, l.id)).agent.log_path, '/logs/dwc-sub-fx-1/stream.jsonl', '会话日志路径随链接记录')
    await say(e, l, '再说一句')
    await drive(e, () => stub.callsOf('send').length === 1, { what: 'dwc send' })
    const send = stub.callsOf('send')[0]
    assert.ok(!send.some((a) => a.startsWith('--confine') || a === '--seat' || a === '--allow-inbound'), '续聊不带任何限定参数')
    stub.finishTurn()
    await drive(e, async () => (await disk(e, l.id)).agent.turns === 2, { what: '第二回合结束' })
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    assert.equal(stub.callsOf('stop').length, 1)
    // 额度读不到：取座位列表第一个并告警
    stub.quotaOutput = 'not json'
    const l2 = await newLink(e, { runner: 'dwc', label: '乙' })
    await say(e, l2, '开始')
    await drive(e, () => stub.callsOf('run').filter((c) => !c.includes('--help')).length === 2, { what: '第二个会话' })
    const run2 = stub.callsOf('run').filter((c) => !c.includes('--help'))[1]
    assert.equal(run2[run2.indexOf('--seat') + 1], '2nd')
    assert.match(await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8'), /quota_unreadable/)
  } finally { await e.close() }
})

test('AC-023 文件往来：对方上传进 inbox 并在详情显示；全部下载为压缩包；删除后本体不存在、记录标已删除、再下载 410', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const up = await http(e.client, 'PUT', l.base + '/upload?name=a.txt', { body: 'AAA' })
    assert.equal(up.status, 200)
    const fileIds: string[] = []
    e.fake.runCommands([async () => undefined]).reply('收到')
    await say(e, l, '看附件')
    const send = await http(e.agentBase, 'PUT', '/agent/files?name=out.md&note=' + encodeURIComponent('结果'), { headers: { authorization: 'Bearer ' + l.key }, body: '# out' })
    assert.equal(send.status, 200); fileIds.push(send.json.id)
    const d = (await e.api('GET', '/links/' + l.id)).json
    assert.deepEqual(d.files.map((f: { direction: string; bytes: number }) => f.direction + ':' + f.bytes).sort(), ['agent_to_client:5', 'client_to_agent:3'])
    const zip = await fetch(e.admin + '/admin/api/links/' + l.id + '/files.zip', { headers: { cookie: (await (async () => { const r = await fetch(e.admin + '/admin/api/login', { method: 'POST', headers: { origin: e.admin, 'content-type': 'application/json' }, body: JSON.stringify({ password: (await import('../helpers/portalEnv.js')).PASSWORD }) }); return (r.headers.get('set-cookie') ?? '').split(';')[0] })()) } })
    assert.equal(zip.status, 200); assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0, 2).toString(), 'PK')
    const rec = d.files.find((f: { direction: string }) => f.direction === 'agent_to_client')
    const body = join(e.cfg.data_dir, 'links', l.id, 'files', rec.id + '-out.md')
    assert.ok(await exists(body))
    assert.equal((await e.api('DELETE', '/links/' + l.id + '/files/' + rec.id)).status, 200)
    assert.ok(!(await exists(body)))
    assert.equal((await http(e.client, 'GET', l.base + '/files/' + rec.id + '/out.md')).status, 410)
    const inboxFile = d.files.find((f: { direction: string }) => f.direction === 'client_to_agent')
    assert.ok(await exists(inboxFile.workspace_path))
    assert.equal((await e.api('DELETE', '/links/' + l.id + '/files')).status, 200)
    assert.ok(!(await exists(inboxFile.workspace_path)), '收件目录的副本一并删除')
    const after = (await e.api('GET', '/links/' + l.id)).json
    assert.ok(after.files.every((f: { deleted_at?: string }) => f.deleted_at), '记录保留并标已删除')
    await sleep(10)
  } finally { await e.close() }
})

test('AC-029 / AC-050 守则文件缺失：拒绝起会话，链接停在 runner_failed 并告警', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const { rm } = await import('node:fs/promises')
    await rm(join(e.cfg.data_dir, 'guard', 'guard.md'))
    await say(e, l, '你好')
    await drive(e, async () => (await disk(e, l.id)).agent.runner_failed === true, { what: '拒绝起会话' })
    assert.equal(e.fake.received.length, 0)
    assert.match(await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8'), /runner_failed.*guard_unavailable/)
    assert.deepEqual(await replies(e, l), [T.T12])
  } finally { await e.close() }
})
