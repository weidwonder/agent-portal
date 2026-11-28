import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startAdmin, type AdminEnv } from './adminHarness.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { ValidationError } from '../../src/util/errors.js'
import type { AdminFacade, LinkDetail } from '../../src/types/api.js'
import type { FileRecord } from '../../src/types/message.js'

const ID = 'lk_00000001'
const J = (v: unknown): string => JSON.stringify(v)

function file(id: string, name: string, over: Partial<FileRecord> = {}): FileRecord {
  return { id, name, bytes: 3, sha256: 'x', ts: '2026-01-01T00:00:00.000Z', direction: 'agent_to_client', ...over }
}
/** 往存档目录放文件本体，并让桩的 linkDetail 带上这些记录。 */
async function withFiles(e: AdminEnv, files: [FileRecord, string | null][]): Promise<void> {
  const dir = join(e.tmp.dir, 'links', ID, 'files'); await mkdir(dir, { recursive: true })
  for (const [r, content] of files) if (content !== null) await writeFile(join(dir, r.id + '-' + r.name), content)
  const orig = e.facade.linkDetail.bind(e.facade)
  const f = e.facade as { linkDetail: AdminFacade['linkDetail'] }
  f.linkDetail = async (id): Promise<LinkDetail> => ({ ...(await orig(id)), files: files.map(([r]) => r) })
}

test('一览与详情：状态筛选参数透传，详情含操作可用性', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login()
    const list = await e.req('GET', '/admin/api/links?status=wait', { cookie: c })
    assert.equal(list.status, 200); assert.equal(list.json<{ id: string }[]>()[0].id, ID)
    const d = await e.req('GET', '/admin/api/links/' + ID, { cookie: c })
    assert.equal(d.json<LinkDetail>().actions.revoke, true)
  } finally { await e.close() }
})

test('建链接：校验失败 422 带全部原因；成功 201 返回 link/url/words', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login()
    const f = e.facade as { createLink: AdminFacade['createLink'] }
    f.createLink = async (req) => {
      if (req.label === '') throw new ValidationError(['label 必填', 'params.branch 不存在'])
      return { link: sampleLink({ label: req.label }), url: 'http://x/l/T', words: '请打开' }
    }
    const bad = await e.req('POST', '/admin/api/links', { cookie: c, body: J({ scenario: 'demo', params: {}, label: '', ttl_days: 7, runner: 'dwc' }) })
    assert.equal(bad.status, 422); assert.deepEqual(bad.json<{ errors: string[] }>().errors, ['label 必填', 'params.branch 不存在'])
    const ok = await e.req('POST', '/admin/api/links', { cookie: c, body: J({ scenario: 'demo', params: {}, label: '小王', ttl_days: 7, runner: 'dwc' }) })
    assert.equal(ok.status, 201); assert.equal(ok.json<{ words: string }>().words, '请打开')
    assert.equal((await e.req('POST', '/admin/api/links', { cookie: c, body: '{bad' })).status, 400)
    f.createLink = async () => { throw Object.assign(new Error('端口池未装：请先执行安装步骤'), { status: 409 }) }
    const conflict = await e.req('POST', '/admin/api/links', { cookie: c, body: J({ scenario: 'demo' }) })
    assert.equal(conflict.status, 409); assert.match(conflict.text, /端口池未装/)
  } finally { await e.close() }
})

test('链接操作：延期默认 7 天、插话校验、锁定无 IP 409、接管与交还', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login(); const p = '/admin/api/links/' + ID
    const days: number[] = []
    ;(e.facade as { extend: AdminFacade['extend'] }).extend = async (_i, d) => { days.push(d) }
    assert.equal((await e.req('POST', p + '/extend', { cookie: c })).status, 200)
    assert.equal((await e.req('POST', p + '/extend', { cookie: c, body: J({ days: 7 }) })).status, 200)
    assert.deepEqual(days, [7, 7])
    assert.equal((await e.req('POST', p + '/extend', { cookie: c, body: J({ days: -1 }) })).status, 422)
    assert.equal((await e.req('POST', p + '/say', { cookie: c, body: J({ text: '  ' }) })).status, 422)
    assert.equal((await e.req('POST', p + '/say', { cookie: c, body: J({ text: '你好' }) })).status, 200)
    assert.equal((await e.req('POST', p + '/ip-lock', { cookie: c, body: J({ locked: true }) })).status, 409)
    e.world.links[0].client.ip = '10.0.0.5'
    assert.equal((await e.req('POST', p + '/ip-lock', { cookie: c, body: J({ locked: true }) })).status, 200)
    assert.equal(e.world.links[0].ip_lock.locked, true)
    assert.equal((await e.req('POST', p + '/ip-lock', { cookie: c, body: J({}) })).status, 422)
    for (const a of ['takeover', 'cancel-takeover', 'release', 'restore', 'retry-prepare']) assert.equal((await e.req('POST', p + '/' + a, { cookie: c })).status, 200, a)
    assert.deepEqual(await e.req('GET', p + '/release-preview', { cookie: c }).then((r) => r.json()), { summary: '', count: 0 })
  } finally { await e.close() }
})

test('恢复暂停：链接暂停时答复系统求助「恢复并提高上限」，未暂停 409', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login(); const p = '/admin/api/links/' + ID + '/unpause'
    assert.equal((await e.req('POST', p, { cookie: c })).status, 409)
    e.world.links[0].paused = { reason: 'daily_turns', at: '2026-01-01T00:00:00.000Z', ask_id: 'ask_9' }
    const got: [string, string[]][] = []
    ;(e.facade as { answerAsk: AdminFacade['answerAsk'] }).answerAsk = async (id, a) => { got.push([id, a[0].selected]) }
    assert.equal((await e.req('POST', p, { cookie: c })).status, 200)
    assert.deepEqual(got, [['ask_9', ['恢复并提高上限']]])
  } finally { await e.close() }
})

test('求助：列表按状态、答复校验', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login()
    assert.equal((await e.req('GET', '/admin/api/asks?status=bogus', { cookie: c })).status, 422)
    assert.deepEqual((await e.req('GET', '/admin/api/asks?status=pending', { cookie: c })).json(), [])
    assert.equal((await e.req('POST', '/admin/api/asks/ask_1/answer', { cookie: c, body: J({ answers: [] }) })).status, 422)
    assert.equal((await e.req('POST', '/admin/api/asks/ask_1/answer', { cookie: c, body: J({ answers: [{ index: 0, selected: ['是'] }] }) })).status, 200)
  } finally { await e.close() }
})

test('AC-039：设置读写，姓名为空 422', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login()
    const put = await e.req('PUT', '/admin/api/settings', { cookie: c, body: J({ admin_name: '小李' }) })
    assert.deepEqual(put.json(), { admin_name: '小李' })
    assert.equal((await e.req('PUT', '/admin/api/settings', { cookie: c, body: J({ admin_name: '' }) })).status, 422)
  } finally { await e.close() }
})

test('AC-024：只认文件编号；图片 PDF 文本 Markdown 可用本机软件打开，其余 403；已删除 410', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login()
    await withFiles(e, [[file('f_1', '图.PNG'), 'x'], [file('f_2', 'a.pdf'), 'x'], [file('f_3', 'n.md'), 'x'], [file('f_4', 't.txt'), 'x'],
      [file('f_5', 'r.docx'), 'x'], [file('f_6', 'p.html'), 'x'], [file('f_7', 'gone.png', { deleted_at: '2026-01-02T00:00:00.000Z' }), null]])
    const p = '/admin/api/links/' + ID + '/files/'
    for (const id of ['f_1', 'f_2', 'f_3', 'f_4']) assert.equal((await e.req('POST', p + id + '/open', { cookie: c })).status, 200, id)
    assert.equal(e.opens.length, 4)
    assert.deepEqual(e.opens[0], ['open', join(e.tmp.dir, 'links', ID, 'files', 'f_1-图.PNG')])
    for (const id of ['f_5', 'f_6']) assert.equal((await e.req('POST', p + id + '/open', { cookie: c })).status, 403, id)
    assert.equal(e.opens.length, 4)
    assert.equal((await e.req('POST', p + 'f_7/open', { cookie: c })).status, 410)
    assert.equal((await e.req('POST', p + 'f_nope/open', { cookie: c })).status, 404)
    assert.equal((await e.req('POST', p + '..%2F..%2Fx/open', { cookie: c })).status, 404)
    assert.equal((await e.req('POST', p + 'f_5/reveal', { cookie: c })).status, 200)
    assert.deepEqual(e.opens[4], ['open', '-R', join(e.tmp.dir, 'links', ID, 'files', 'f_5-r.docx')])
  } finally { await e.close() }
})

test('文件下载、全部下载（zip）、删除', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login()
    await withFiles(e, [[file('f_1', '报告.docx'), 'hello'], [file('f_2', '报告.docx'), 'world'], [file('f_3', 'gone.txt', { deleted_at: 'x' }), null]])
    const p = '/admin/api/links/' + ID
    const dl = await e.req('GET', p + '/files/f_1', { cookie: c })
    assert.equal(dl.status, 200); assert.equal(dl.text, 'hello')
    assert.match(dl.headers['content-disposition'], /attachment; filename\*=UTF-8''%E6%8A%A5%E5%91%8A\.docx/)
    assert.equal(dl.headers['x-content-type-options'], 'nosniff')
    assert.equal((await e.req('GET', p + '/files/f_3', { cookie: c })).status, 410)
    const zip = await e.req('GET', p + '/files.zip', { cookie: c })
    assert.equal(zip.status, 200); assert.equal(zip.headers['content-type'], 'application/zip')
    assert.ok(zip.text.includes('hello') && zip.text.includes('world'))
    assert.ok(zip.text.startsWith('PK'))
    assert.equal((await e.req('DELETE', p + '/files/f_1', { cookie: c })).status, 200)
    assert.equal((await e.req('DELETE', p + '/files', { cookie: c })).status, 200)
    assert.deepEqual(e.world.calls.filter((x) => x.startsWith('admin.delete')), ['admin.deleteFile', 'admin.deleteAllFiles'])
  } finally { await e.close() }
})

test('AC-032 接口侧：merge-preview 透传；merge-back 须带 digest，清单变化 409，一致则执行', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login(); const p = '/admin/api/links/' + ID
    let digest = 'd1'; const merged: string[] = []
    const f = e.facade as { mergePreview: AdminFacade['mergePreview']; mergeBack: AdminFacade['mergeBack'] }
    f.mergePreview = async () => ({ files: [{ path: 'a.md', status: 'added', is_doc: true }], commits_hint: 1, target_branch: 'portal/x', digest })
    f.mergeBack = async (_i, d) => { merged.push(d); return { branch: 'portal/x' } }
    assert.equal((await e.req('GET', p + '/merge-preview', { cookie: c })).json<{ digest: string }>().digest, 'd1')
    assert.equal((await e.req('POST', p + '/merge-back', { cookie: c, body: J({}) })).status, 422)
    // 同一管理接口内，坏 JSON 请求体的状态码一致（400），merge-back 与普通路由相同
    assert.equal((await e.req('POST', p + '/merge-back', { cookie: c, body: '{oops' })).status, 400)
    assert.equal((await e.req('POST', p + '/say', { cookie: c, body: '{oops' })).status, 400)
    digest = 'd2'
    const stale = await e.req('POST', p + '/merge-back', { cookie: c, body: J({ digest: 'd1' }) })
    assert.equal(stale.status, 409); assert.equal(stale.json<{ preview: { digest: string } }>().preview.digest, 'd2')
    assert.deepEqual(merged, [])
    const ok = await e.req('POST', p + '/merge-back', { cookie: c, body: J({ digest: 'd2' }) })
    assert.deepEqual(ok.json(), { branch: 'portal/x' }); assert.deepEqual(merged, ['d2'])
  } finally { await e.close() }
})

test('日志与入口请求记录由注入的读取器提供；未装配 501', async () => {
  const e = await startAdmin({ readLog: async (_id, tail) => 'tail=' + tail, requests: async () => [{ ip: '1.2.3.4' }] })
  try {
    const c = await e.login(); const p = '/admin/api/links/' + ID
    assert.equal((await e.req('GET', p + '/log?tail=5', { cookie: c })).text, 'tail=5')
    assert.equal((await e.req('GET', p + '/log?tail=99999', { cookie: c })).text, 'tail=2000')
    assert.deepEqual((await e.req('GET', p + '/requests', { cookie: c })).json(), [{ ip: '1.2.3.4' }])
  } finally { await e.close() }
  const e2 = await startAdmin()
  try { assert.equal((await e2.req('GET', '/admin/api/links/' + ID + '/log', { cookie: await e2.login() })).status, 501) } finally { await e2.close() }
})

test('SSE：事件流推送 PortalEvent，断开后取消订阅；notify-test 走同一通道', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login()
    const ac = new AbortController()
    const res = await fetch(e.base + '/admin/api/stream', { headers: { cookie: c }, signal: ac.signal })
    assert.equal(res.status, 200); assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
    const reader = res.body!.getReader(); const dec = new TextDecoder(); let buf = ''
    const read = async (needle: string): Promise<void> => { while (!buf.includes(needle)) { const r = await reader.read(); if (r.done) throw new Error('closed'); buf += dec.decode(r.value) } }
    await read(': ok')
    assert.equal(e.world.listeners.size, 1)
    for (const l of e.world.listeners) l({ type: 'help_new', link_id: ID, ask_id: 'ask_1' })
    await read('"ask_id":"ask_1"')
    assert.match(buf, /data: \{"type":"help_new"/)
    assert.equal((await e.req('POST', '/admin/api/notify-test', { cookie: c })).status, 200)
    await read('notify_test')
    ac.abort()
    for (let i = 0; i < 50 && e.world.listeners.size > 0; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(e.world.listeners.size, 0)
  } finally { await e.close() }
})

test('场景：列表与依赖选项（param 之外的查询参数作上下文）', async () => {
  const e = await startAdmin()
  try {
    const c = await e.login(); let seen: unknown[] = []
    ;(e.facade as { scenarioOptions: AdminFacade['scenarioOptions'] }).scenarioOptions = async (n, p, ctx) => { seen = [n, p, ctx]; return ['main', 'dev'] }
    assert.deepEqual((await e.req('GET', '/admin/api/scenarios', { cookie: c })).json(), [])
    assert.deepEqual((await e.req('GET', '/admin/api/scenarios/prd/options?param=branch&project=p1', { cookie: c })).json(), ['main', 'dev'])
    assert.deepEqual(seen, ['prd', 'branch', { project: 'p1' }])
    assert.equal((await e.req('GET', '/admin/api/scenarios/prd/options', { cookie: c })).status, 422)
  } finally { await e.close() }
})
