import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStores } from '../../src/store/index.js'
import { createIpGuard } from '../../src/engine/ipguard.js'
import { makeTmp } from '../helpers/tmpData.js'
import { FakeClock } from '../helpers/fakeClock.js'
import { sampleLink } from '../helpers/sampleLink.js'
import type { LinkRecord } from '../../src/types/link.js'

const TOKEN = 'GOODTOKEN0000001'
async function open(over: Partial<LinkRecord> = {}) {
  const tmp = await makeTmp('ipguard'); const clock = new FakeClock()
  const st = createStores(tmp.dir, clock)
  await st.links.create(sampleLink({ id: 'lk_00000001', token: TOKEN, ...over }))
  const alerts: { code: string; link: string; text: string }[] = []
  const guard = createIpGuard({
    links: st.links, clock, localAddresses: () => ['127.0.0.1', '::1', '192.168.50.20'],
    alert: (code, link, text) => { alerts.push({ code, link: link.id, text }) },
  })
  return { tmp, clock, st, guard, alerts }
}
const linkOf = (r: Awaited<ReturnType<ReturnType<typeof createIpGuard>['resolveClient']>>): LinkRecord => {
  assert.ok('link' in r, 'expected link, got ' + JSON.stringify(r)); return r.link
}

test('AC-012 令牌不存在 401；失效 410；准备中 503', async () => {
  for (const [status, code] of [['expired', 410], ['revoked', 410], ['cleaned', 410], ['preparing', 503], ['prepare_failed', 503]] as const) {
    const { tmp, guard } = await open({ status })
    try { assert.deepEqual(await guard.resolveClient(TOKEN, '10.0.0.1', false), { error: code }) } finally { await tmp.cleanup() }
  }
  const { tmp, guard } = await open()
  try { assert.deepEqual(await guard.resolveClient('NOPE', '10.0.0.1', false), { error: 401 }) } finally { await tmp.cleanup() }
})

test('AC-024 有效期已过但状态仍是 active：立即 410，并触发转入到期', async () => {
  const { tmp, clock, st } = await open()
  try {
    const expired: string[] = []
    const guard = createIpGuard({ links: st.links, clock, alert: () => {}, expire: (l) => { expired.push(l.id) } })
    await clock.advance(8 * 86_400_000)
    assert.deepEqual(await guard.resolveClient(TOKEN, '10.0.0.1', false), { error: 410 })
    assert.deepEqual(expired, ['lk_00000001'])
  } finally { await tmp.cleanup() }
})

test('AC-012 锁定后同 IP 正常，其他 IP 403 且 10 分钟内同 IP 只通知一次', async () => {
  const { tmp, guard, alerts, clock } = await open({ ip_lock: { locked: true, ip: '10.0.0.1' }, client: { ip: '10.0.0.1', ips_seen: ['10.0.0.1'] } })
  try {
    assert.equal(linkOf(await guard.resolveClient(TOKEN, '10.0.0.1', false)).id, 'lk_00000001')
    assert.deepEqual(await guard.resolveClient(TOKEN, '10.0.0.9', false), { error: 403 })
    assert.deepEqual(await guard.resolveClient(TOKEN, '10.0.0.9', true), { error: 403 })
    assert.equal(alerts.filter((a) => a.code === 'ip_mismatch').length, 1)
    await guard.resolveClient(TOKEN, '10.0.0.8', false)
    assert.equal(alerts.filter((a) => a.code === 'ip_mismatch').length, 2) // 另一个 IP 单独计
    await clock.advance(10 * 60_000 + 1)
    await guard.resolveClient(TOKEN, '10.0.0.9', false)
    assert.equal(alerts.filter((a) => a.code === 'ip_mismatch').length, 3)
    assert.ok(alerts.every((a) => a.link === 'lk_00000001'))
  } finally { await tmp.cleanup() }
})

test('AC-012 未锁：第一个业务请求记 client.ip，第二个新 IP 放行并通知（每个新 IP 一次）', async () => {
  const { tmp, guard, alerts, st } = await open()
  try {
    await guard.resolveClient(TOKEN, '10.0.0.1', false)
    assert.equal(alerts.length, 0)
    const l1 = await st.links.get('lk_00000001')
    assert.equal(l1?.client.ip, '10.0.0.1'); assert.deepEqual(l1?.client.ips_seen, ['10.0.0.1'])
    assert.equal(linkOf(await guard.resolveClient(TOKEN, '10.0.0.2', false)).client.ips_seen.length, 2)
    assert.deepEqual(alerts.map((a) => a.code), ['new_ip'])
    await guard.resolveClient(TOKEN, '10.0.0.2', false)
    assert.equal(alerts.length, 1)
    assert.equal((await st.links.get('lk_00000001'))?.client.ip, '10.0.0.1') // 首个 IP 不变
  } finally { await tmp.cleanup() }
})

test('AC-012 ips_seen 最多 20 个，满则丢最早；已见 IP 不触发写入', async () => {
  const { tmp, guard, st } = await open()
  try {
    for (let i = 1; i <= 22; i++) await guard.resolveClient(TOKEN, '10.0.1.' + i, false)
    const l = await st.links.get('lk_00000001')
    assert.equal(l?.client.ips_seen.length, 20)
    assert.equal(l?.client.ips_seen[0], '10.0.1.3'); assert.equal(l?.client.ips_seen[19], '10.0.1.22')
    const v = l!.version
    await guard.resolveClient(TOKEN, '10.0.1.22', false)
    assert.equal((await st.links.get('lk_00000001'))?.version, v)
  } finally { await tmp.cleanup() }
})

test('AC-058 入口页请求不占 IP、不通知、不写链接', async () => {
  const { tmp, guard, alerts, st } = await open()
  try {
    const v = (await st.links.get('lk_00000001'))!.version
    await guard.resolveClient(TOKEN, '66.249.0.1', true)
    const l = await st.links.get('lk_00000001')
    assert.equal(l?.client.ip, undefined); assert.deepEqual(l?.client.ips_seen, []); assert.equal(l?.version, v)
    await guard.resolveClient(TOKEN, '10.0.0.1', false)
    assert.equal((await st.links.get('lk_00000001'))?.client.ip, '10.0.0.1')
    assert.equal(alerts.length, 0)
  } finally { await tmp.cleanup() }
})

test('自测链接：来源不是本机 403，本机放行（含 ::ffff: 映射地址）', async () => {
  const { tmp, guard } = await open({ self_test: true })
  try {
    assert.deepEqual(await guard.resolveClient(TOKEN, '10.0.0.1', false), { error: 403 })
    assert.ok('link' in await guard.resolveClient(TOKEN, '127.0.0.1', false))
    assert.ok('link' in await guard.resolveClient(TOKEN, '::ffff:192.168.50.20', false))
  } finally { await tmp.cleanup() }
})

test('限流：不存在的令牌按来源 IP 每分钟超 20 次 429；有效令牌不受影响；窗口滑动', async () => {
  const { tmp, guard, clock } = await open()
  try {
    for (let i = 0; i < 20; i++) assert.deepEqual(await guard.resolveClient('BAD' + i, '10.9.9.9', false), { error: 401 })
    assert.deepEqual(await guard.resolveClient('BAD', '10.9.9.9', false), { error: 429 })
    assert.ok('link' in await guard.resolveClient(TOKEN, '10.9.9.9', false)) // 有效令牌不受 429 影响
    assert.deepEqual(await guard.resolveClient('BAD', '10.9.9.8', false), { error: 401 }) // 别的 IP 不受影响
    await clock.advance(61_000)
    assert.deepEqual(await guard.resolveClient('BAD', '10.9.9.9', false), { error: 401 })
  } finally { await tmp.cleanup() }
})

test('有效令牌的请求不计入限流计数', async () => {
  const { tmp, guard } = await open()
  try {
    for (let i = 0; i < 30; i++) await guard.resolveClient(TOKEN, '10.8.8.8', true)
    assert.deepEqual(await guard.resolveClient('BAD', '10.8.8.8', false), { error: 401 })
  } finally { await tmp.cleanup() }
})

test('预览密钥解析：自测链接来源不是本机标 self_test（T11），自测链接 IP 锁不符不标（T02）', async () => {
  const { tmp, guard } = await open({ self_test: true, preview_key: 'PK', ip_lock: { locked: true, ip: '127.0.0.1' }, client: { ip: '127.0.0.1', ips_seen: ['127.0.0.1'] } })
  try {
    assert.deepEqual(await guard.resolvePreview('PK', '10.0.0.9'), { error: 403, self_test: true })
    assert.deepEqual(await guard.resolvePreview('PK', '192.168.50.20'), { error: 403 }, '本机网卡地址但不是锁定的地址')
    const ok = await guard.resolvePreview('PK', '127.0.0.1')
    assert.ok('link' in ok && ok.link.id === 'lk_00000001')
    assert.deepEqual(await guard.resolvePreview('NOPE', '127.0.0.1'), { error: 404 })
  } finally { await tmp.cleanup() }
})
