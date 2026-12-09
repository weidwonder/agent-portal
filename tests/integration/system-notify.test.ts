import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { NOTIFY_SCRIPT } from '../../src/engine/sysnotify.js'
import type { Exec } from '../../src/runner/dwc.js'
import { drive, makeEnv, prdRequest } from '../helpers/portalEnv.js'
import { sampleRequest } from '../helpers/s3Env.js'
import { startAdmin } from './adminHarness.js'

// 宿主 macOS 系统通知：新求助与告警（含求助超时升级）弹通知；配置可关；失败只写 events.log；测试接口走登录与同源校验。

function recorder(exitCode = 0) {
  const calls: string[][] = []
  const exec: Exec = async (argv) => { calls.push(argv); return { stdout: '', stderr: 'denied', exitCode } }
  return { calls, exec }
}
const texts = (argv: string[]) => ({ title: argv.at(-2)!, body: argv.at(-1)! })
const MIN = 60_000
/** 本机装没装 terminal-notifier 不影响用例：osascript 用例一律当作没装。 */
const noNotifier = async () => false
const TN = '/opt/homebrew/bin/terminal-notifier'
const withNotifier = async (p: string) => p === TN

async function newLink(e: Awaited<ReturnType<typeof makeEnv>>) {
  const r = await e.api('POST', '/links', prdRequest())
  assert.equal(r.status, 201)
  return e.portal.core.stores.links.get(r.json.link.id) as Promise<NonNullable<Awaited<ReturnType<typeof e.portal.core.stores.links.get>>>>
}

test('新求助：弹一条系统通知，正文带给谁与原因，不含令牌与代理密钥', async () => {
  const rec = recorder()
  const e = await makeEnv({ config: { notify: { system: true } }, portal: { notifyExec: rec.exec, platform: 'darwin', notifierExists: noNotifier } })
  try {
    const link = await newLink(e)
    await e.portal.core.asks.create(link, sampleRequest())
    await drive(e, () => rec.calls.length === 1, { what: '收到一次系统通知' })
    const argv = rec.calls[0]
    assert.equal(argv[0], '/usr/bin/osascript')
    assert.deepEqual(argv.slice(1, 1 + NOTIFY_SCRIPT.length * 2), NOTIFY_SCRIPT.flatMap((l) => ['-e', l]))
    assert.deepEqual(texts(argv), { title: '代理有事等你回答', body: '产品经理甲：数据库连不上' })
    for (const a of argv) { assert.ok(!a.includes(link.token)); assert.ok(!a.includes(link.agent_key)) }
  } finally { await e.close() }
})

test('求助超时升级：满 30 分钟的 ask_unanswered 告警也弹系统通知', async () => {
  const rec = recorder()
  const e = await makeEnv({ config: { notify: { system: true } }, portal: { notifyExec: rec.exec, platform: 'darwin', notifierExists: noNotifier } })
  try {
    const link = await newLink(e)
    await e.portal.core.asks.create(link, sampleRequest())
    await drive(e, () => rec.calls.length >= 1, { what: '新求助通知' })
    rec.calls.length = 0
    await drive(e, () => rec.calls.some((c) => texts(c).title === '求助超时无人答复'), { stepMs: MIN, tries: 40, what: '升级通知' })
    const t = texts(rec.calls.find((c) => texts(c).title === '求助超时无人答复')!)
    assert.match(t.body, /^产品经理甲：求助超过 30 分钟无人答复/)
  } finally { await e.close() }
})

test('其他告警走同一通道；告警正文里的链接与引号只作参数', async () => {
  const rec = recorder()
  const e = await makeEnv({ config: { notify: { system: true } }, portal: { notifyExec: rec.exec, platform: 'darwin', notifierExists: noNotifier } })
  try {
    const link = await newLink(e)
    await e.portal.core.alert('new_ip', link.id, '新来源 "x" http://192.168.50.20:7300/l/' + link.token + '/chat')
    await drive(e, () => rec.calls.length === 1, { what: '告警通知' })
    const t = texts(rec.calls[0])
    assert.equal(t.title, '需要你处理')
    assert.match(t.body, /^产品经理甲：新来源/)
    assert.ok(!t.body.includes(link.token))
    assert.equal(rec.calls[0].length, 1 + NOTIFY_SCRIPT.length * 2 + 2)
  } finally { await e.close() }
})

test('notify.system=false 或非 darwin：不弹', async () => {
  for (const [config, platform] of [[{ notify: { system: false } }, 'darwin'], [{ notify: { system: true } }, 'linux']] as const) {
    const rec = recorder()
    const e = await makeEnv({ config, portal: { notifyExec: rec.exec, platform, notifierExists: noNotifier } })
    try {
      const link = await newLink(e)
      await e.portal.core.asks.create(link, sampleRequest())
      await e.portal.core.alert('new_ip', link.id, 'x')
      await new Promise((r) => setTimeout(r, 100))
      assert.equal(rec.calls.length, 0)
    } finally { await e.close() }
  }
})

test('osascript 失败：只在 events.log 留一行，求助与告警流程照常', async () => {
  const rec = recorder(1)
  const e = await makeEnv({ config: { notify: { system: true } }, portal: { notifyExec: rec.exec, platform: 'darwin', notifierExists: noNotifier } })
  try {
    const link = await newLink(e)
    const { ask_id } = await e.portal.core.asks.create(link, sampleRequest())
    await drive(e, async () => (await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8').catch(() => '')).includes('system_notify_failed'), { what: 'events.log 记失败' })
    const log = await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8')
    assert.match(log, /\| system_notify_failed \| - \| - \| 系统通知失败：osascript 退出码 1/)
    assert.equal((await e.api('GET', '/asks?status=pending')).json.some((a: { id: string }) => a.id === ask_id), true)
  } finally { await e.close() }
})

test('POST /notify-system-test：端到端弹一条测试通知并回结果；配置关闭回 disabled', async () => {
  const rec = recorder()
  const e = await makeEnv({ config: { notify: { system: true } }, portal: { notifyExec: rec.exec, platform: 'darwin', notifierExists: noNotifier } })
  try {
    const r = await e.api('POST', '/notify-system-test')
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { ok: true, system: 'sent' })
    assert.equal(rec.calls.length, 1)
    assert.equal(texts(rec.calls[0]).title, '测试通知')
  } finally { await e.close() }
  const off = recorder()
  const e2 = await makeEnv({ config: { notify: { system: false } }, portal: { notifyExec: off.exec, platform: 'darwin', notifierExists: noNotifier } })
  try {
    assert.deepEqual((await e2.api('POST', '/notify-system-test')).json, { ok: true, system: 'disabled' })
    assert.equal(off.calls.length, 0)
  } finally { await e2.close() }
})

test('POST /notify-system-test 走既有登录与同源校验：未登录 401、跨源 403、都不弹通知；未接线回 501', async () => {
  const calls: number[] = []
  const e = await startAdmin({ systemNotifyTest: async () => { calls.push(1); return 'sent' } })
  try {
    const cookie = await e.login()
    assert.equal((await e.req('POST', '/admin/api/notify-system-test')).status, 401)
    assert.equal((await e.req('POST', '/admin/api/notify-system-test', { cookie, origin: 'http://evil.example' })).status, 403)
    assert.equal((await e.req('POST', '/admin/api/notify-system-test', { cookie, origin: null })).status, 403)
    assert.equal(calls.length, 0)
    assert.equal((await e.req('POST', '/admin/api/notify-system-test', { cookie })).status, 200)
    assert.equal(calls.length, 1)
  } finally { await e.close() }
  const e2 = await startAdmin()
  try { assert.equal((await e2.req('POST', '/admin/api/notify-system-test', { cookie: await e2.login() })).status, 501) } finally { await e2.close() }
})

test('装了 terminal-notifier：求助与求助超时点开求助收件箱，链接告警点开该链接详情，无链接告警与测试通知点开管理台首页；分组按链接或告警类型', async () => {
  const rec = recorder()
  const e = await makeEnv({ config: { notify: { system: true } }, portal: { notifyExec: rec.exec, platform: 'darwin', notifierExists: withNotifier } })
  const opt = (argv: string[], k: string) => argv[argv.indexOf(k) + 1]
  try {
    const home = 'http://127.0.0.1:' + e.ports.admin + '/admin/'
    const link = await newLink(e)
    await e.portal.core.asks.create(link, sampleRequest())
    await drive(e, () => rec.calls.length === 1, { what: '求助通知' })
    assert.equal(rec.calls[0][0], TN)
    assert.equal(opt(rec.calls[0], '-title'), '代理有事等你回答')
    assert.equal(opt(rec.calls[0], '-message'), '产品经理甲：数据库连不上')
    assert.equal(opt(rec.calls[0], '-group'), 'agent-portal.help.' + link.id)
    assert.equal(opt(rec.calls[0], '-open'), home + '#/inbox')
    for (const a of rec.calls[0]) { assert.ok(!a.includes(link.token)); assert.ok(!a.includes(link.agent_key)) }

    await e.portal.core.alert('new_ip', link.id, '-open "x" http://192.168.50.20:7300/l/' + link.token + '/chat')
    await drive(e, () => rec.calls.length === 2, { what: '链接告警通知' })
    assert.equal(opt(rec.calls[1], '-group'), 'agent-portal.link.' + link.id)
    assert.equal(opt(rec.calls[1], '-open'), home + '#/links/' + link.id)
    assert.ok(!opt(rec.calls[1], '-message').includes(link.token))
    assert.equal(rec.calls[1].length, 9)

    await e.portal.core.alert('config_reload_failed', undefined, '-open http://evil.example')
    await drive(e, () => rec.calls.length === 3, { what: '无链接告警通知' })
    assert.equal(opt(rec.calls[2], '-group'), 'agent-portal.alert.config_reload_failed')
    assert.equal(opt(rec.calls[2], '-open'), home)
    assert.match(opt(rec.calls[2], '-message'), /^－open \[链接\]$/)

    assert.deepEqual((await e.api('POST', '/notify-system-test')).json, { ok: true, system: 'sent' })
    assert.equal(opt(rec.calls[3], '-group'), 'agent-portal.test')
    assert.equal(opt(rec.calls[3], '-open'), home)

    await drive(e, () => rec.calls.some((c) => opt(c, '-title') === '求助超时无人答复'), { stepMs: MIN, tries: 40, what: '升级通知' })
    const up = rec.calls.find((c) => opt(c, '-title') === '求助超时无人答复')!
    assert.equal(opt(up, '-group'), 'agent-portal.help.' + link.id, '超时通知替换同一链接的求助通知')
    assert.equal(opt(up, '-open'), home + '#/inbox')
  } finally { await e.close() }
})

test('配置 notify.notifier_path 不可执行：改用 osascript，events.log 记一行', async () => {
  const rec = recorder()
  const e = await makeEnv({ config: { notify: { system: true, notifier_path: '/nonexistent/terminal-notifier' } }, portal: { notifyExec: rec.exec, platform: 'darwin', notifierExists: withNotifier } })
  try {
    assert.deepEqual((await e.api('POST', '/notify-system-test')).json, { ok: true, system: 'sent' })
    assert.equal(rec.calls[0][0], '/usr/bin/osascript')
    const log = await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8')
    assert.match(log, /system_notify_failed .*notify\.notifier_path/)
  } finally { await e.close() }
})
