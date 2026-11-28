import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DwcStub } from '../helpers/dwcStub.js'
import { drive, http, makeEnv, newLink, type Env, type NewLink } from '../helpers/portalEnv.js'

const HOUR = 3_600_000
const say = (e: Env, l: NewLink, text: string) => http(e.client, 'POST', l.base + '/say', { body: text })
const countIn = async (e: Env, re: RegExp): Promise<number> =>
  ((await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8').catch(() => '')).match(re) ?? []).length

const dwcEnv = (seats: string[], stub: DwcStub) => makeEnv({
  config: { runner: { default: 'dwc', dwc: { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats }, claude: { enabled: false, command: 'claude' } } },
  portal: { exec: (argv, o) => stub.exec(argv, o) },
})
const started = (stub: DwcStub): number => stub.callsOf('run').filter((c) => !c.includes('--help')).length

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
