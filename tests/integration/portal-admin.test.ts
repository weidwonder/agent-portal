import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { T } from '../../src/guard/texts.js'
import { http, makeEnv, prdRequest } from '../helpers/portalEnv.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)

test('AC-002 建链接成功：link.json 含令牌、暗号、端口；克隆无敏感文件；同分支可连开两个链接', async () => {
  const e = await makeEnv()
  try {
    const r = await e.api('POST', '/links', prdRequest())
    assert.equal(r.status, 201, r.text)
    const { link, url, words } = r.json
    assert.equal(link.status, 'active')
    assert.equal(link.agent_key, '', '管理台响应不含代理密钥')
    assert.ok(url.startsWith(e.cfg.public_base + '/l/'))
    assert.ok(words.includes(url))
    const disk = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', link.id, 'link.json'), 'utf8'))
    assert.match(disk.token, /^[A-Za-z0-9]{16}$/); assert.match(disk.envelope_tag, /^[0-9a-f]{6}$/)
    assert.ok(disk.preview_port >= e.ports.pool.from && disk.preview_port <= e.ports.pool.to)
    const repo = join(e.cfg.data_dir, 'workspaces', link.id, 'repo')
    assert.ok(await exists(join(repo, 'README.md')))
    assert.ok(!(await exists(join(repo, '.env'))), '敏感文件已清除')
    assert.ok(!(await exists(join(repo, 'docs', 'secret'))), '追加排除目录已清除')
    assert.deepEqual(disk.removed_paths.sort(), ['.env', 'docs/secret'])
    const agentJson = JSON.parse(await readFile(join(e.cfg.data_dir, 'workspaces', link.id, '.portal', 'agent.json'), 'utf8'))
    assert.equal(agentJson.link_id, link.id); assert.equal(agentJson.api, e.ports.agent ? 'http://127.0.0.1:' + e.ports.agent : '')
    const r2 = await e.api('POST', '/links', prdRequest({ label: '产品经理乙' }))
    assert.equal(r2.status, 201)
    assert.notEqual(r2.json.link.preview_port, link.preview_port, '各有独立端口')
    const list = await e.api('GET', '/links')
    assert.equal(list.json.length, 2); assert.ok(list.json.every((x: { chat_status: string; agent_status: string }) => x.chat_status === 'wait' && x.agent_status === 'not_started'))
    const events = await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8').catch(() => '')
    assert.ok(!events.includes(disk.token) && !events.includes(disk.envelope_tag))
  } finally { await e.close() }
})

test('管理台一览与详情带对方地址 url（与建链接返回的一致）；对方接口拿不到 url 字段', async () => {
  const e = await makeEnv()
  try {
    const r = await e.api('POST', '/links', prdRequest())
    assert.equal(r.status, 201, r.text)
    const { link, url } = r.json
    const list = await e.api('GET', '/links')
    assert.equal(list.json.length, 1)
    assert.equal(list.json[0].url, url)
    assert.equal(list.json[0].url, e.cfg.public_base + '/l/' + JSON.parse(await readFile(join(e.cfg.data_dir, 'links', link.id, 'link.json'), 'utf8')).token)
    const detail = await e.api('GET', '/links/' + link.id)
    assert.equal(detail.json.url, url)
    const token = url.split('/l/')[1]
    const msgs = await http(e.client, 'GET', '/l/' + token + '/messages')
    assert.equal(msgs.status, 200, msgs.text)
    assert.doesNotMatch(msgs.text, /"url"/, '对方的消息接口不含 url 字段')
    assert.ok(!msgs.text.includes(url), '对方的消息接口不含完整地址')
  } finally { await e.close() }
})

test('AC-001 建链接参数非法：一次返回全部错误，不落盘', async () => {
  const e = await makeEnv()
  try {
    const r = await e.api('POST', '/links', { scenario: 'prd', params: { project: 'Nope', branch: 'zzz' }, label: '', ttl_days: 3, runner: 'fake' })
    assert.equal(r.status, 422, r.text)
    assert.ok(r.json.errors.length >= 3, r.text)
    assert.deepEqual(await readdir(join(e.cfg.data_dir, 'links')).catch(() => []), [])
    assert.deepEqual(await readdir(join(e.cfg.data_dir, 'workspaces')).catch(() => []), [])
    const bad = await e.api('POST', '/links', prdRequest({ params: { project: 'Proj', branch: 'no-such-branch' } }))
    assert.equal(bad.status, 422); assert.match(bad.json.errors.join(), /branch/)
  } finally { await e.close() }
})

test('AC-054 端口池未装：建链接 409 带安装步骤；补齐锚点后重载恢复', async () => {
  const e = await makeEnv({ noAnchor: true })
  try {
    assert.equal(e.portal.core.portPool().ready, false)
    const r = await e.api('POST', '/links', prdRequest())
    assert.equal(r.status, 409); assert.match(r.json.message, /dwc install --system/)
    assert.match(await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8'), /port_pool_missing/)
    const lines: string[] = []
    for (let p = e.ports.pool.from; p <= e.ports.pool.to; p++) for (const c of e.cfg.inbound.cidrs) lines.push(p + '@' + c)
    const { writeFile } = await import('node:fs/promises')
    await writeFile(e.cfg.inbound.anchor_file, lines.join('\n') + '\n')
    assert.equal((await e.portal.reload()).ok, true)
    assert.equal((await e.api('POST', '/links', prdRequest())).status, 201)
  } finally { await e.close() }
})

test('自测链接不需要局域网端口：端口池未装时仍可建（只限 allow_unconfined 开启时的自测链接）', async () => {
  const e = await makeEnv({ noAnchor: true, config: { allow_unconfined: true } })
  try {
    assert.equal(e.portal.core.portPool().ready, false)
    assert.equal((await e.api('POST', '/links', prdRequest())).status, 409, '普通链接仍被端口池拦下')
    const r = await e.api('POST', '/links', prdRequest({ self_test: true }))
    assert.equal(r.status, 201, r.text)
    assert.equal(r.json.link.self_test, true)
  } finally { await e.close() }
})

test('AC-003 工作区准备失败：prepare_failed、无残留、端口已释放；对方得到 T01；重试后恢复', async () => {
  const e = await makeEnv()
  try {
    const wsDir = join(e.cfg.data_dir, 'workspaces')
    await mkdir(e.cfg.data_dir, { recursive: true })
    await writeFile(wsDir, 'not a directory') // 让建工作区目录失败
    const r = await e.api('POST', '/links', prdRequest())
    assert.equal(r.status, 201, r.text)
    assert.equal(r.json.link.status, 'prepare_failed')
    assert.equal(r.json.link.prepare_error, 'prepare_error')
    const id = r.json.link.id
    const ports = JSON.parse(await readFile(join(e.cfg.data_dir, 'ports.json'), 'utf8').catch(() => '{}'))
    assert.deepEqual(Object.keys(ports), [], '端口已释放')
    const token = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8')).token
    const c = await http(e.client, 'GET', '/l/' + token + '/messages')
    assert.equal(c.status, 503); assert.equal(c.text, T.T01)
    const detail = await e.api('GET', '/links/' + id)
    assert.equal(detail.json.actions.retry_prepare, true)
    assert.match(await readFile(join(e.cfg.data_dir, 'events.log'), 'utf8'), /prepare_failed/)
    await rm(wsDir)
    assert.equal((await e.api('POST', '/links/' + id + '/retry-prepare')).status, 200)
    const after = await e.api('GET', '/links/' + id)
    assert.equal(after.json.link.status, 'active'); assert.equal(after.json.link.prepare_error, undefined)
    assert.ok(await exists(join(wsDir, id, 'repo', 'README.md')))
  } finally { await e.close() }
})
