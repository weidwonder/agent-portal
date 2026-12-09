import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DwcStub } from '../helpers/dwcStub.js'
import { drive, http, makeEnv, newLink, type Env, type NewLink } from '../helpers/portalEnv.js'
import { makeTmp } from '../helpers/tmpData.js'

const HOUR = 3_600_000
const say = (e: Env, l: NewLink, text: string) => http(e.client, 'POST', l.base + '/say', { body: text })
const countIn = async (e: Env, re: RegExp): Promise<number> =>
  ((await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8').catch(() => '')).match(re) ?? []).length

const dwcEnv = (seats: string[], stub: DwcStub, scenariosDir?: string) => makeEnv({
  config: { runner: { default: 'dwc', dwc: { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats }, claude: { enabled: false, command: 'claude' } } },
  portal: { exec: (argv, o) => stub.exec(argv, o), ...(scenariosDir ? { scenariosDir } : {}) },
})
const runs = (stub: DwcStub): string[][] => stub.callsOf('run').filter((c) => !c.includes('--help'))
const started = (stub: DwcStub): number => runs(stub).length
const seatOf = (argv: string[]): string => argv[argv.indexOf('--seat') + 1]
const linkJson = async (e: Env, id: string): Promise<any> => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
/** dwc quota 的 JSON 输出：每项 [席位, 5 小时剩余 %, 周剩余 %]。 */
const quotaJson = (rows: [string, number, number][]): string => JSON.stringify({
  ok: true, seats: rows.map(([seat, five, week]) => ({ seat, status: 'normal', five_hour_remaining_pct: five, five_hour_resets_at: null, long_window_kind: 'week', week_remaining_pct: week, week_resets_at: '2026-12-12T00:00:00Z', note: '' })),
})

test('选座：只配置一个座位时不读额度、不告警，直接用该座位', async () => {
  const stub = new DwcStub()
  stub.quotaOutput = 'not json'
  const e = await dwcEnv(['solo'], stub)
  try {
    for (const label of ['甲', '乙']) {
      const l = await newLink(e, { runner: 'dwc', label })
      await say(e, l, '开始')
    }
    await drive(e, () => started(stub) === 2, { what: '两个会话' })
    for (const run of stub.callsOf('run').filter((c) => !c.includes('--help'))) assert.equal(run[run.indexOf('--seat') + 1], 'solo')
    assert.equal(stub.callsOf('quota').length, 0, '单座位不读额度')
    assert.equal(await countIn(e, /quota_unreadable/g), 0)
  } finally { await e.close() }
})

test('选座：多个座位读不到额度时告警，同一原因 1 小时内只告警一次', async () => {
  const stub = new DwcStub()
  stub.quotaOutput = 'not json'
  const e = await dwcEnv(['2nd', 'seatA'], stub)
  try {
    const go = async (label: string, n: number): Promise<void> => {
      const l = await newLink(e, { runner: 'dwc', label })
      await say(e, l, '开始')
      await drive(e, () => started(stub) === n, { what: '会话 ' + n })
    }
    await go('甲', 1)
    assert.equal(await countIn(e, /quota_unreadable/g), 1)
    await go('乙', 2)
    assert.equal(await countIn(e, /quota_unreadable/g), 1, '1 小时内同一原因不重复告警')
    await e.clock.advance(HOUR + 60_000)
    await go('丙', 3)
    assert.equal(await countIn(e, /quota_unreadable/g), 2, '过了 1 小时再次告警')
  } finally { await e.close() }
})

// 2026-12-09 现场（链接 lk_2ea8cd2e）：读不到额度选了座位列表第一个 2nd（5 小时额度 0%），会话拿到会话名后立即失败（status failed、带会话 id），
// 此后自动重试与管理员重试都在 2nd 上续聊同一会话。从未完成过回合的会话失败后，重试 MUST 丢弃会话名、按当时额度重新选座。
test('选座：首个回合前会话因席位额度用尽失败，重试按当时额度重新选座、新起会话，不在原席位续聊（lk_2ea8cd2e）', async () => {
  const stub = new DwcStub()
  stub.quotaOutput = 'not json'
  stub.exhaustedSeats.add('2nd')
  const e = await dwcEnv(['2nd', 'rey'], stub)
  try {
    const l = await newLink(e, { runner: 'dwc', label: '甲' })
    await say(e, l, '开始')
    await drive(e, () => started(stub) === 1, { what: '首个会话' })
    assert.equal(seatOf(runs(stub)[0]), '2nd', '读不到额度时取座位列表第一个')
    stub.quotaOutput = quotaJson([['2nd', 0, 60], ['rey', 100, 90]])
    await drive(e, () => started(stub) === 2, { what: '重新起会话' })
    assert.equal(seatOf(runs(stub)[1]), 'rey', '按当时额度重新选座')
    assert.equal(stub.callsOf('send').length, 0, '没有在原席位续聊失败的会话')
    const firstName = [...stub.sessions.keys()][0]; const secondName = [...stub.sessions.keys()][1]
    stub.scriptReply('你好'); stub.finishTurn()
    await drive(e, async () => (await linkJson(e, l.id)).agent.turns === 1, { what: '回合完成' })
    const link = await linkJson(e, l.id)
    assert.equal(link.seat, 'rey'); assert.equal(link.agent.session_name, secondName); assert.notEqual(secondName, firstName)
    assert.equal(link.agent.runner_failed, false)
  } finally { await e.close() }
})

test('选座：场景固定了席位时，首个回合前会话失败后重试仍用固定席位、不读额度', async () => {
  const scen = await makeTmp('scen-fixed-seat')
  const prd = join(scen.dir, 'prd')
  await cp(join(import.meta.dirname, '..', '..', 'scenarios', 'prd'), prd, { recursive: true })
  const mf = join(prd, 'scenario.json')
  const man = JSON.parse(await readFile(mf, 'utf8'))
  man.runner = { ...man.runner, seat: '2nd' }
  await writeFile(mf, JSON.stringify(man, null, 2))
  const stub = new DwcStub()
  stub.exhaustedSeats.add('2nd')
  const e = await dwcEnv(['rey', '2nd'], stub, scen.dir)
  try {
    const l = await newLink(e, { runner: 'dwc', label: '甲' })
    await say(e, l, '开始')
    await drive(e, () => started(stub) === 1, { what: '首个会话' })
    stub.exhaustedSeats.delete('2nd')
    await drive(e, () => started(stub) === 2, { what: '重新起会话' })
    assert.deepEqual(runs(stub).map(seatOf), ['2nd', '2nd'], '固定席位不换')
    assert.equal(stub.callsOf('send').length, 0, '新起会话，不续聊失败的会话')
    assert.equal(stub.callsOf('quota').length, 0, '固定席位不读额度')
    await drive(e, async () => (await linkJson(e, l.id)).agent.session_name === [...stub.sessions.keys()][1], { what: '新会话名落盘' })
    assert.equal((await linkJson(e, l.id)).seat, '2nd')
  } finally { await e.close(); await scen.cleanup() }
})

const ASK = {
  reason: '需要确认范围', verb: '确认', matter: '导出范围', background: '背景', tried: [],
  questions: [{ header: '范围', question: '导出哪些？', kind: 'single', options: [{ label: '全部', description: '全部导出' }, { label: '部分', description: '只导出一部分' }] }],
}
/** 首个回合里代理经代理接口对外做的事：发话、发文件、求助。宿主动作的记录在 host-actions.test.ts 断言。 */
const ACTS: [string, (e: Env, l: NewLink) => ReturnType<typeof http>][] = [
  ['发话', (e, l) => http(e.agentBase, 'POST', '/agent/say', { headers: { authorization: 'Bearer ' + l.key, 'content-type': 'application/json' }, body: JSON.stringify({ text: '收到，我先看一下' }) })],
  ['发文件', (e, l) => http(e.agentBase, 'PUT', '/agent/files?name=a.txt', { headers: { authorization: 'Bearer ' + l.key }, body: 'hello' })],
  ['求助', (e, l) => http(e.agentBase, 'POST', '/agent/asks', { headers: { authorization: 'Bearer ' + l.key, 'content-type': 'application/json' }, body: JSON.stringify(ASK) })],
]

for (const [what, act] of ACTS) {
  test('选座：首个回合里代理已经' + what + '、会话随后失败：不丢弃会话、不换席位，重试续聊原会话', async () => {
    const stub = new DwcStub()
    const e = await dwcEnv(['2nd', 'rey'], stub)
    try {
      stub.quotaOutput = quotaJson([['2nd', 90, 60], ['rey', 85, 90]])
      const l = await newLink(e, { runner: 'dwc', label: '甲' })
      await say(e, l, '开始')
      await drive(e, () => started(stub) === 1, { what: '首个会话' })
      assert.equal(seatOf(runs(stub)[0]), '2nd')
      const r = await act(e, l)
      assert.ok(r.status === 200 || r.status === 201, r.text)
      assert.ok((await linkJson(e, l.id)).agent.acted_at, what + '记下 acted_at')
      stub.failRunning()
      stub.quotaOutput = quotaJson([['2nd', 0, 60], ['rey', 100, 90]])
      await drive(e, () => stub.callsOf('send').length === 1, { what: '续聊原会话' })
      assert.equal(started(stub), 1, '没有新起会话')
      const link = await linkJson(e, l.id)
      assert.equal(link.seat, '2nd'); assert.equal(link.agent.session_name, [...stub.sessions.keys()][0])
      const kept = (await e.portal.core.stores.events.read(l.id)).filter((x) => x.kind === 'session_kept')
      assert.equal(kept.length, 1, '保留原会话时记事件')
    } finally { await e.close() }
  })
}
