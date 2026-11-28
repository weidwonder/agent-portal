import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import { buildAgentRoutes } from '../../src/http/agent/routes.js'
import type { AgentFacade } from '../../src/types/api.js'
import type { AskRequest } from '../../src/types/ask.js'
import { TooLargeError, ValidationError } from '../../src/util/errors.js'
import { httpRequest } from '../helpers/httpClient.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { createStubWorld, stubAgentFacade } from '../helpers/stubFacades.js'
import { serveRoutes, type TestServer } from './support/agentServer.js'

const KEY_A = 'a'.repeat(64)
const KEY_B = 'b'.repeat(64)
const askBody: AskRequest = {
  reason: '需要确认范围', verb: '确认', matter: '导出范围', background: '背景', tried: [],
  questions: [{ header: '范围', question: '导出哪些？', kind: 'single', options: [{ label: '全部', description: '全部导出' }, { label: '部分', description: '只导出一部分' }] }],
}
const auth = (key: string): Record<string, string> => ({ authorization: 'Bearer ' + key })
const json = (key: string, body: unknown): { headers: Record<string, string>; body: string } => ({
  headers: { ...auth(key), 'content-type': 'application/json' }, body: JSON.stringify(body),
})

let server: TestServer | undefined
const opened: TestServer[] = []
afterEach(async () => { await Promise.all(opened.splice(0).map((s) => s.close())); server = undefined })

async function start(over: Partial<AgentFacade> = {}, opts?: { askCliWaitSeconds?: number }) {
  const world = createStubWorld({ links: [sampleLink({ id: 'lk_a', agent_key: KEY_A }), sampleLink({ id: 'lk_b', agent_key: KEY_B, token: 'UUUUUUUUUUUUUUUU' })] })
  const facade = { ...stubAgentFacade(world), ...over }
  server = await serveRoutes(buildAgentRoutes(facade, opts)); opened.push(server)
  return { world, base: server.url }
}

describe('AC-013 代理接口鉴权', () => {
  it('无密钥、格式不对、密钥错都是 401，且不触达门面业务方法', async () => {
    const { world, base } = await start()
    for (const headers of [{}, { authorization: 'Basic xxx' }, { authorization: 'Bearer ' }, auth('z'.repeat(64))]) {
      const r = await httpRequest('POST', base + '/agent/say', { headers: { ...headers, 'content-type': 'application/json' }, body: '{"text":"hi"}' })
      assert.equal(r.status, 401)
    }
    assert.ok(!world.calls.includes('agent.say'))
  })

  it('密钥只能操作自己的链接', async () => {
    const { world, base } = await start()
    const r = await httpRequest('POST', base + '/agent/say', json(KEY_B, { text: '给 B' }))
    assert.equal(r.status, 200)
    assert.equal(world.messages.get('lk_b')?.length, 1)
    assert.equal(world.messages.get('lk_a'), undefined)
  })

  it('链接已结束返回 410（所有路由）', async () => {
    const world = createStubWorld({ links: [sampleLink({ agent_key: KEY_A, status: 'expired' })] })
    server = await serveRoutes(buildAgentRoutes(stubAgentFacade(world))); opened.push(server)
    const r = await httpRequest('GET', server.url + '/agent/whoami', { headers: auth(KEY_A) })
    assert.equal(r.status, 410)
    const e = await httpRequest('POST', server.url + '/agent/events', json(KEY_A, { title: 't', text: 'x' }))
    assert.equal(e.status, 410)
  })

  it('路由表不含 /admin，未知路径 404', async () => {
    const { base } = await start()
    assert.equal((await httpRequest('GET', base + '/admin/api/links', { headers: auth(KEY_A) })).status, 404)
    assert.equal((await httpRequest('GET', base + '/agent/nothing', { headers: auth(KEY_A) })).status, 404)
  })

  it('门面抛未知错误时 500 且不泄漏内部信息、不含密钥', async () => {
    const { base } = await start({ async say() { throw new Error('boom /secret/path ' + KEY_A) } })
    const r = await httpRequest('POST', base + '/agent/say', json(KEY_A, { text: 'x' }))
    assert.equal(r.status, 500)
    assert.ok(!r.text.includes('boom') && !r.text.includes(KEY_A))
  })
})

describe('求助路由（AC-014 AC-015 AC-016 接口侧）', () => {
  it('POST /agent/asks 201 返回 ask_id 与 hold_sent', async () => {
    const { world, base } = await start()
    const r = await httpRequest('POST', base + '/agent/asks', json(KEY_A, askBody))
    assert.equal(r.status, 201)
    assert.deepEqual(r.json(), { ask_id: 'ask_1', hold_sent: true })
    assert.equal(world.asks.length, 1)
  })

  it('校验失败 422 带 errors[]；请求体不是 JSON 或不是对象同样 422，且不调用门面', async () => {
    const { world, base } = await start({ async ask() { throw new ValidationError(['题数必须 1–4 题', 'header 超过 12 字']) } })
    const r = await httpRequest('POST', base + '/agent/asks', json(KEY_A, askBody))
    assert.equal(r.status, 422)
    assert.deepEqual(r.json(), { errors: ['题数必须 1–4 题', 'header 超过 12 字'] })
    for (const body of ['not json', '[]', 'null', '"s"']) {
      const bad = await httpRequest('POST', base + '/agent/asks', { headers: auth(KEY_A), body })
      assert.equal(bad.status, 422, body)
      assert.ok(Array.isArray(bad.json<{ errors: string[] }>().errors))
    }
    assert.ok(!world.calls.includes('agent.ask'))
  })

  it('GET /agent/asks/:id 透传 pending / answered / cancelled', async () => {
    const { world, base } = await start()
    await httpRequest('POST', base + '/agent/asks', json(KEY_A, askBody))
    const p = await httpRequest('GET', base + '/agent/asks/ask_1?wait=0', { headers: auth(KEY_A) })
    assert.deepEqual(p.json(), { status: 'pending' })
    world.asks[0].status = 'answered'; world.asks[0].answers = [{ index: 0, selected: ['全部'] }]
    const a = await httpRequest('GET', base + '/agent/asks/ask_1?wait=0', { headers: auth(KEY_A) })
    assert.deepEqual(a.json(), { status: 'answered', answers: [{ index: 0, selected: ['全部'] }], client_messages: [] })
    world.asks[0].status = 'cancelled'; world.asks[0].cancelled_reason = 'takeover'
    const c = await httpRequest('GET', base + '/agent/asks/ask_1?wait=0', { headers: auth(KEY_A) })
    assert.deepEqual(c.json(), { status: 'cancelled', reason: 'takeover' })
  })

  it('wait 被钳到 ask_cli_wait_seconds；缺省或非法按 0 处理；负数按 0', async () => {
    const seen: number[] = []
    const { base } = await start({ async awaitAsk(_l, _id, waitMs) { seen.push(waitMs); return { status: 'pending' } } }, { askCliWaitSeconds: 7 })
    for (const q of ['?wait=999', '?wait=3', '', '?wait=abc', '?wait=-5']) await httpRequest('GET', base + '/agent/asks/x' + q, { headers: auth(KEY_A) })
    assert.deepEqual(seen, [7000, 3000, 0, 0, 0])
  })

  it('等待中客户端断开则 signal 被取消', async () => {
    let aborted: Promise<boolean> | undefined
    const { base } = await start({
      awaitAsk(_l, _id, _ms, signal) {
        aborted = new Promise((ok) => signal.addEventListener('abort', () => ok(true)))
        return new Promise(() => {})
      },
    })
    const ac = new AbortController()
    const p = fetch(base + '/agent/asks/x?wait=100', { headers: auth(KEY_A), signal: ac.signal }).catch(() => {})
    await new Promise((ok) => setTimeout(ok, 100))
    ac.abort(); await p
    assert.equal(await aborted, true)
  })
})

describe('say / files / artifacts / events / whoami', () => {
  it('say：缺 text 或非字符串 422', async () => {
    const { base } = await start()
    assert.equal((await httpRequest('POST', base + '/agent/say', json(KEY_A, {}))).status, 422)
    assert.equal((await httpRequest('POST', base + '/agent/say', json(KEY_A, { text: 5 }))).status, 422)
    const ok = await httpRequest('POST', base + '/agent/say', json(KEY_A, { text: '你好' }))
    assert.deepEqual(ok.json(), { seq: 1 })
  })

  it('PUT /agent/files：流式交给门面，返回 id/bytes/sha256；名字与说明原样传入', async () => {
    let got: { name: string; note: string } | undefined
    const real = stubAgentFacade()
    const { base } = await start({ async sendFile(l, name, note, body) { got = { name, note }; return real.sendFile(l, name, note, body) } })
    const r = await httpRequest('PUT', base + '/agent/files?name=' + encodeURIComponent('需求 v1.md') + '&note=' + encodeURIComponent('第一版'), { headers: auth(KEY_A), body: 'hello' })
    assert.equal(r.status, 200)
    const out = r.json<{ id: string; bytes: number; sha256: string }>()
    assert.equal(out.bytes, 5)
    assert.equal(out.sha256, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
    assert.deepEqual(got, { name: '需求 v1.md', note: '第一版' })
  })

  it('files：缺 name 422；门面抛 TooLargeError 413；ValidationError 422', async () => {
    const { base } = await start({ async sendFile() { throw new TooLargeError(10) } })
    assert.equal((await httpRequest('PUT', base + '/agent/files', { headers: auth(KEY_A), body: 'x' })).status, 422)
    assert.equal((await httpRequest('PUT', base + '/agent/files?name=a.txt', { headers: auth(KEY_A), body: 'x' })).status, 413)
    const b = await start({ async sendFile(_l, _n, _t, body) { for await (const _ of body as AsyncIterable<Buffer>) void _; throw new ValidationError(['文件名非法']) } })
    const r = await httpRequest('PUT', b.base + '/agent/files?name=a.txt', { headers: auth(KEY_A), body: 'x' })
    assert.equal(r.status, 422); assert.deepEqual(r.json(), { errors: ['文件名非法'] })
  })

  it('artifacts：preview 与 file 两种形态透传；形态不对 422；门面 ValidationError 422（端口不符）', async () => {
    const seen: unknown[] = []
    const { base } = await start({
      async registerArtifact(_l, req) {
        seen.push(req)
        if (req.kind === 'preview' && req.port !== 7310) throw new ValidationError(['端口不是分配给本链接的预览端口'])
        return { id: 'art_9', url: 'http://10.0.0.5:7310/a.html', reachable: true }
      },
    })
    const ok = await httpRequest('POST', base + '/agent/artifacts', json(KEY_A, { kind: 'preview', title: '原型', note: '说明', port: 7310, path: 'preview/a.html' }))
    assert.equal(ok.status, 200)
    assert.deepEqual(ok.json(), { id: 'art_9', url: 'http://10.0.0.5:7310/a.html', reachable: true })
    const f = await httpRequest('POST', base + '/agent/artifacts', json(KEY_A, { kind: 'file', title: 'PRD', note: '', file_id: 'f_00000002' }))
    assert.equal(f.status, 200)
    assert.deepEqual(seen[1], { kind: 'file', title: 'PRD', note: '', file_id: 'f_00000002' })
    const wrongPort = await httpRequest('POST', base + '/agent/artifacts', json(KEY_A, { kind: 'preview', title: 't', note: 'n', port: 9999 }))
    assert.equal(wrongPort.status, 422)
    for (const bad of [{ kind: 'other' }, { kind: 'preview', title: 't', note: 'n' }, { kind: 'preview', title: 't', note: 'n', port: '7310' }, { kind: 'file', title: 't', note: 'n' }]) {
      assert.equal((await httpRequest('POST', base + '/agent/artifacts', json(KEY_A, bad))).status, 422, JSON.stringify(bad))
    }
    assert.equal(seen.length, 3)
  })

  it('events：202 返回 queued/merged；缺 title/text 422；门面 429 状态错误透传 429', async () => {
    const { base } = await start()
    const r = await httpRequest('POST', base + '/agent/events', json(KEY_A, { title: '页面批注', text: '有新写回', dedupe_key: 'a.html' }))
    assert.equal(r.status, 202)
    assert.deepEqual(r.json(), { queued: true, merged: false })
    assert.equal((await httpRequest('POST', base + '/agent/events', json(KEY_A, { title: 't' }))).status, 422)
    const limited = await start({ async postEvent() { throw Object.assign(new Error('rate'), { status: 429 }) } })
    assert.equal((await httpRequest('POST', limited.base + '/agent/events', json(KEY_A, { title: 't', text: 'x' }))).status, 429)
  })

  it('whoami：返回 link_id、preview_port、workspace、ask_wait、file_mb', async () => {
    const world = createStubWorld({ links: [sampleLink({ agent_key: KEY_A, workspace: { root: '/data/ws/lk', inbox: '/data/ws/lk/inbox', preview: '/data/ws/lk/preview' } })] })
    server = await serveRoutes(buildAgentRoutes(stubAgentFacade(world), { askCliWaitSeconds: 1 })); opened.push(server)
    const r = await httpRequest('GET', server.url + '/agent/whoami', { headers: auth(KEY_A) })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json(), { link_id: 'lk_00000001', preview_port: 7310, workspace: '/data/ws/lk', ask_wait: 1, file_mb: 50 })
  })

  it('响应与错误正文不含令牌与密钥（AC-013 秘密不外泄）', async () => {
    const { base } = await start()
    const r = await httpRequest('GET', base + '/agent/whoami', { headers: auth(KEY_A) })
    assert.ok(!r.text.includes('TTTTTTTTTTTTTTTT') && !r.text.includes(KEY_A))
  })
})
