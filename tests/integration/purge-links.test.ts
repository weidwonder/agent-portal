import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { T } from '../../src/guard/texts.js'
import { createLinksStore } from '../../src/store/links.js'
import { dataPaths } from '../../src/store/paths.js'
import type { LinkRecord } from '../../src/types/link.js'
import { drive, http, makeEnv, newLink, type Env, type NewLink } from '../helpers/portalEnv.js'

const upload = (e: Env, l: NewLink, name: string, body: string) => http(e.client, 'PUT', l.base + '/upload?name=' + encodeURIComponent(name), { body })
const sendFile = (e: Env, l: NewLink, name: string, body: string) =>
  http(e.agentBase, 'PUT', '/agent/files?name=' + encodeURIComponent(name), { headers: { authorization: 'Bearer ' + l.key }, body })

// 彻底删除（FR-058 / AC-076）：状态门禁、数据与令牌、在跑会话先停后删、批量部分失败、留痕。

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)
const linkDir = (e: Env, id: string): string => join(e.cfg.data_dir, 'links', id)
const setStatus = (e: Env, id: string, status: LinkRecord['status']): Promise<LinkRecord> => e.portal.core.stores.links.update(id, (x) => { x.status = status })
const ports = async (e: Env): Promise<Record<string, string>> => JSON.parse(await readFile(join(e.cfg.data_dir, 'ports.json'), 'utf8').catch(() => '{}'))
const eventsLog = (e: Env): Promise<string> => readFile(join(e.cfg.data_dir, 'events.log'), 'utf8').catch(() => '')

/** 往链接目录里放齐各类按链接存放的数据，并在工作区放收件、预览文件。 */
async function populate(e: Env, l: NewLink): Promise<void> {
  const s = e.portal.core.stores
  await s.messages.append(l.id, { role: 'client', kind: 'chat', text: '你好', file_ids: [], client_visible: true, takeover: false })
  await s.events.append(l.id, { kind: 'note', text: 'x' })
  await mkdir(join(linkDir(e, l.id), 'files'), { recursive: true }); await writeFile(join(linkDir(e, l.id), 'files', 'f_1-a.txt'), 'body')
  await writeFile(join(l.root, 'inbox', '0001-a.txt'), 'in'); await writeFile(join(l.root, 'preview', 'index.html'), '<p>x</p>')
}

test('AC-076 状态门禁：进行中、准备中一律 409 且什么都不删；不存在 404', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e); await populate(e, l)
    assert.equal((await e.api('DELETE', '/links/' + l.id)).status, 409, 'active')
    await setStatus(e, l.id, 'preparing')
    assert.equal((await e.api('DELETE', '/links/' + l.id)).status, 409, 'preparing')
    await setStatus(e, l.id, 'active')
    assert.ok(await exists(join(linkDir(e, l.id), 'link.json'))); assert.ok(await exists(join(l.root, 'repo')))
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 200, '链接仍可用')
    assert.equal((await e.api('DELETE', '/links/lk_nosuch01')).status, 404)
    assert.equal((await e.api('DELETE', '/links/..%2Fx')).status >= 400, true)
    assert.doesNotMatch(await eventsLog(e), /link_purged/)
  } finally { await e.close() }
})

test('AC-076 彻底删除：目录与工作区消失、端口登记释放、令牌 410、一览与详情不再出现、留痕；场景数据与项目文件不动', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, { label: '要删的甲' }); await populate(e, l)
    const keep = await newLink(e, { label: '留着的乙' })
    const scenarioData = join(e.cfg.data_dir, 'scenario-data', 'prd'); await mkdir(scenarioData, { recursive: true }); await writeFile(join(scenarioData, 'k.json'), '{}')
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    assert.equal(Object.values(await ports(e)).includes(l.id), true)
    const r = await e.api('DELETE', '/links/' + l.id)
    assert.equal(r.status, 200)
    assert.ok(!(await exists(linkDir(e, l.id))), '链接目录')
    assert.ok(!(await exists(l.root)), '工作区（含克隆、收件、预览）')
    assert.equal(Object.values(await ports(e)).includes(l.id), false, '端口登记')
    assert.equal(Object.values(await ports(e)).includes(keep.id), true, '别的链接的端口不动')
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 410)
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).text, T.T03)
    assert.equal((await http(e.client, 'GET', l.base)).status, 410)
    assert.equal((await http(e.client, 'GET', '/l/NoSuchTokenNoSuchTokenNoSuch')).status, 401, '从没有过的令牌仍是 401')
    const rows = (await e.api('GET', '/links?status=all')).json as { id: string }[]
    assert.deepEqual(rows.map((x) => x.id), [keep.id])
    assert.equal((await e.api('GET', '/links/' + l.id)).status, 404)
    assert.equal((await e.api('DELETE', '/links/' + l.id)).status, 404, '重复删除')
    // 令牌散列落盘：重启后仍 410；散列文件里没有令牌原文
    const fresh = createLinksStore(dataPaths(e.cfg.data_dir))
    assert.equal(await fresh.isPurged(l.token), true); assert.equal(await fresh.isPurged(keep.token), false)
    assert.ok(!(await readFile(join(e.cfg.data_dir, 'purged-tokens.json'), 'utf8')).includes(l.token))
    // 留痕：全局 events.log 追加一行，给谁、编号、谁删的；原有日志不删
    const line = (await eventsLog(e)).split('\n').find((x) => x.includes('link_purged'))!
    const f = line.split(' | ')
    assert.equal(f[1], 'link_purged'); assert.equal(f[2], l.id); assert.equal(f[3], '要删的甲'); assert.match(f[4], /管理员「.+」/)
    assert.ok(Date.parse(f[0]) > 0)
    assert.ok(await exists(join(scenarioData, 'k.json')), '场景数据目录不删')
    assert.ok(await exists(join(e.project, 'README.md')), '项目目录不动')
    assert.ok(await exists(join(linkDir(e, keep.id), 'link.json')))
  } finally { await e.close() }
})

test('AC-076 已过期与准备失败的链接同样可删（准备失败时工作区可能不完整）', async () => {
  const e = await makeEnv()
  try {
    const a = await newLink(e); const b = await newLink(e)
    await setStatus(e, a.id, 'expired'); await setStatus(e, b.id, 'prepare_failed')
    await e.portal.core.workspace.cleanup(await e.portal.core.stores.links.get(b.id) as LinkRecord) // 模拟准备中途失败后没有工作区
    assert.equal((await e.api('DELETE', '/links/' + a.id)).status, 200)
    assert.equal((await e.api('DELETE', '/links/' + b.id)).status, 200)
    assert.ok(!(await exists(linkDir(e, a.id)))); assert.ok(!(await exists(linkDir(e, b.id)))); assert.ok(!(await exists(a.root)))
    assert.deepEqual((await e.api('GET', '/links?status=all')).json, [])
  } finally { await e.close() }
})

test('AC-076 仍有在跑的会话：先停会话、托管服务与宿主动作，再删；会话停不下来则 409 且什么都不删', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    e.fake.reply('第一次')
    await http(e.client, 'POST', l.base + '/say', { body: '开始' })
    await drive(e, async () => (await e.portal.core.stores.links.get(l.id))!.agent.turns === 1, { what: '首回合' })
    const session = (await e.portal.core.stores.links.get(l.id))!.agent.session_name!
    assert.notEqual((await e.fake.poll({ kind: 'fake', name: session })).state, 'gone')
    await setStatus(e, l.id, 'revoked') // 收回时会话没能停下的状态：stop_pending
    const calls: string[] = []
    const hosted = e.portal.core.hosted; const actions = e.portal.core.actions
    const stop = hosted.stop.bind(hosted); const cancel = actions.cancelLink.bind(actions)
    hosted.stop = async (id) => { calls.push('hosted.stop'); await stop(id) }
    actions.cancelLink = (id) => { calls.push('actions.cancelLink'); cancel(id) }
    e.fake.failStop(1)
    const refused = await e.api('DELETE', '/links/' + l.id)
    assert.equal(refused.status, 409); assert.match(refused.text, /没能停下/)
    assert.ok(await exists(join(linkDir(e, l.id), 'link.json'))); assert.ok(await exists(join(l.root, 'repo')), '停不下来就不删工作区')
    assert.deepEqual(calls, [])
    assert.equal((await e.api('DELETE', '/links/' + l.id)).status, 200)
    assert.equal((await e.fake.poll({ kind: 'fake', name: session })).state, 'gone', '会话已停')
    assert.deepEqual(calls, ['hosted.stop', 'actions.cancelLink'])
    assert.ok(!(await exists(linkDir(e, l.id)))); assert.ok(!(await exists(l.root)))
    assert.equal((await http(e.client, 'GET', l.base + '/messages')).status, 410)
  } finally { await e.close() }
})

test('AC-077 批量：只接受三种状态；ids 钉住范围；单条失败进失败清单、不影响其他；进行中的链接不受影响', async () => {
  const e = await makeEnv()
  try {
    // 端口池只有 4 个：先建四条，戊等甲释放端口后再建
    const [rev, exp, pf, act] = [await newLink(e, { label: '甲' }), await newLink(e, { label: '乙' }), await newLink(e, { label: '丙' }), await newLink(e, { label: '丁' })]
    await setStatus(e, rev.id, 'revoked'); await setStatus(e, exp.id, 'expired'); await setStatus(e, pf.id, 'prepare_failed')
    for (const bad of [[], ['active'], ['revoked', 'bogus'], ['preparing'], 'revoked', [1]]) {
      assert.equal((await e.api('POST', '/links/purge', { statuses: bad })).status, 422, JSON.stringify(bad))
    }
    assert.equal((await e.api('POST', '/links/purge', {})).status, 422)
    assert.equal((await e.api('POST', '/links/purge', { statuses: ['revoked'], ids: 'x' })).status, 422)
    for (const l of [rev, exp, pf, act]) assert.ok(await exists(linkDir(e, l.id)), '校验失败不删')
    // ids 只含 rev：exp 虽然状态在集合内但不在名单里，不删；act 是进行中，即使写进 ids 也不删
    const part = await e.api('POST', '/links/purge', { statuses: ['revoked', 'expired'], ids: [rev.id, act.id] })
    assert.equal(part.status, 200); assert.deepEqual(part.json, { deleted: [{ id: rev.id, label: '甲' }], failed: [] })
    assert.ok(await exists(linkDir(e, exp.id))); assert.ok(await exists(linkDir(e, act.id)))
    // 戊的会话停不下来 → 失败清单；乙、丙照常删除
    const stuck = await newLink(e, { label: '戊' }); await setStatus(e, stuck.id, 'revoked')
    await e.portal.core.stores.links.update(stuck.id, (x) => { x.agent.session_name = 'fake-stuck' })
    e.portal.core.stopSession = async (l) => l.id !== stuck.id
    const all = await e.api('POST', '/links/purge', { statuses: ['revoked', 'expired', 'prepare_failed'] })
    assert.equal(all.status, 200)
    assert.deepEqual(all.json.deleted.map((x: { id: string }) => x.id).sort(), [exp.id, pf.id].sort())
    assert.equal(all.json.failed.length, 1); assert.equal(all.json.failed[0].id, stuck.id); assert.equal(all.json.failed[0].label, '戊'); assert.match(all.json.failed[0].reason, /没能停下/)
    assert.ok(await exists(linkDir(e, stuck.id)), '失败的保持原样'); assert.ok(await exists(stuck.root))
    assert.ok(await exists(linkDir(e, act.id)), '进行中的从未被碰')
    assert.equal((await http(e.client, 'GET', act.base + '/messages')).status, 200)
    const purged = (await eventsLog(e)).split('\n').filter((x) => x.includes('link_purged')).length
    assert.equal(purged, 3, '每条成功删除各留一行痕迹')
    assert.deepEqual((await e.api('POST', '/links/purge', { statuses: ['expired'] })).json, { deleted: [], failed: [] })
  } finally { await e.close() }
})

test('AC-076 令牌清单：清单损坏不影响未知令牌（仍 401 并计入限流）；已删令牌连发不计入限流；并发删除两条都落盘；非法编号 404', async () => {
  const e = await makeEnv()
  try {
    const a = await newLink(e); const b = await newLink(e)
    await setStatus(e, a.id, 'revoked'); await setStatus(e, b.id, 'revoked')
    const [ra, rb] = await Promise.all([e.api('DELETE', '/links/' + a.id), e.api('DELETE', '/links/' + b.id)])
    assert.deepEqual([ra.status, rb.status], [200, 200])
    const fresh = createLinksStore(dataPaths(e.cfg.data_dir))
    assert.equal(await fresh.isPurged(a.token), true); assert.equal(await fresh.isPurged(b.token), true, '并发删除的两条令牌散列都在')
    for (let i = 0; i < 30; i++) assert.equal((await http(e.client, 'GET', a.base + '/messages')).status, 410, '已删令牌不计入来源 IP 的失败限流，连发不会变 429')
    // 清单损坏：未知令牌按没见过处理（401），不是 500
    await writeFile(join(e.cfg.data_dir, 'purged-tokens.json'), '{not json')
    assert.equal(await createLinksStore(dataPaths(e.cfg.data_dir)).isPurged('whatever'), false)
    assert.equal((await e.api('DELETE', '/links/bad')).status, 404)
    assert.equal((await e.api('DELETE', '/links/..%2Fx')).status, 404)
  } finally { await e.close() }
})

test('AC-076 令牌清单冷启动并发：全新 store 同时删两条，两个散列都在', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e); const rec = (await e.portal.core.stores.links.get(l.id)) as LinkRecord
    const paths = dataPaths(join(e.cfg.data_dir, 'race'))
    const store = createLinksStore(paths)
    await store.create({ ...rec, id: 'lk_race0001', token: 'TokenRaceOne', agent_key: 'k1' }); await store.create({ ...rec, id: 'lk_race0002', token: 'TokenRaceTwo', agent_key: 'k2' })
    await Promise.all([store.purge('lk_race0001'), store.purge('lk_race0002')]) // 没有预热过清单
    const fresh = createLinksStore(paths)
    assert.equal(await fresh.isPurged('TokenRaceOne'), true); assert.equal(await fresh.isPurged('TokenRaceTwo'), true)
  } finally { await e.close() }
})

test('AC-076 删除中途失败：链接转 cleaned，不能再恢复或延期，再删一次成功；事件日志记 purge_failed', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e); await populate(e, l)
    await setStatus(e, l.id, 'revoked')
    const links = e.portal.core.stores.links; const real = links.purge.bind(links)
    let boom = true
    links.purge = async (id) => { if (boom) { boom = false; throw new Error('disk full') } return real(id) }
    assert.equal((await e.api('DELETE', '/links/' + l.id)).status >= 500, true)
    const cur = (await links.get(l.id))!
    assert.equal(cur.status, 'cleaned')
    assert.ok(!(await exists(l.root)), '工作区已删')
    assert.equal((await e.api('POST', '/links/' + l.id + '/restore')).status, 409, '不能撤销收回成无工作区的链接')
    assert.equal((await e.api('POST', '/links/' + l.id + '/extend', { days: 7 })).status, 409)
    assert.equal(((await e.api('GET', '/links/' + l.id)).json as { actions: { purge: boolean } }).actions.purge, true, '详情仍给彻底删除入口')
    assert.match(await readFile(join(linkDir(e, l.id), 'events.jsonl'), 'utf8'), /purge_failed/)
    assert.equal((await e.api('DELETE', '/links/' + l.id)).status, 200)
    assert.ok(!(await exists(linkDir(e, l.id))))
    // 保留期满清理后的 cleaned 链接同样可删（单条与批量）
    const c = await newLink(e); await setStatus(e, c.id, 'cleaned')
    const batch = await e.api('POST', '/links/purge', { statuses: ['cleaned'] })
    assert.deepEqual(batch.json.deleted.map((x: { id: string }) => x.id), [c.id])
    assert.ok(!(await exists(linkDir(e, c.id))))
    const c2 = await newLink(e); await setStatus(e, c2.id, 'cleaned')
    assert.equal((await e.api('DELETE', '/links/' + c2.id)).status, 200)
  } finally { await e.close() }
})

test('AC-076 往来文件在 transfer 目录里是归档，彻底删除不碰（含去重共用的本体）；回落存在 data/ 里的往来文件照删', async () => {
  const e = await makeEnv()
  try {
    // 有 transfer 目录：本体在项目目录 .tmp/transfer/ 下
    const l = await newLink(e)
    const t = JSON.parse(await readFile(join(linkDir(e, l.id), 'link.json'), 'utf8')).workspace.transfer as { dir: string; in: string; out: string }
    const a = await upload(e, l, 'a.txt', 'same'); const b = await upload(e, l, 'b.txt', 'same') // 同内容：b 共用 a 的本体
    assert.equal(b.json.dup_of, a.json.id)
    assert.equal((await sendFile(e, l, 'out.md', '# out')).status, 200)
    await setStatus(e, l.id, 'revoked')
    assert.equal((await e.api('DELETE', '/links/' + l.id)).status, 200)
    assert.ok(!(await exists(linkDir(e, l.id))), '记录目录删了')
    assert.equal(await readFile(join(t.in, 'a.txt'), 'utf8'), 'same', '收到：本体仍在')
    assert.equal(await readFile(join(t.out, 'out.md'), 'utf8'), '# out', '发出：本体仍在')
    // 没有目录参数的场景：本体在 data/links/<id>/files，跟着链接一起删
    const p = await newLink(e, { scenario: 'plain', params: {}, exclude_paths: [] })
    assert.equal((await upload(e, p, 'x.txt', 'data copy')).status, 200)
    assert.equal((await readdir(join(linkDir(e, p.id), 'files'))).length, 1, '本体在 data/ 里')
    await setStatus(e, p.id, 'expired')
    assert.equal((await e.api('DELETE', '/links/' + p.id)).status, 200)
    assert.ok(!(await exists(linkDir(e, p.id))))
  } finally { await e.close() }
})
