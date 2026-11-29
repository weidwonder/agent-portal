import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { copyFile, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LINK_ENDED_EXIT, renderCommand, SERVE_REFUSED_EXIT } from '../../src/core/hosted.js'
import { loadScenarios } from '../../src/scenario/registry.js'
import type { PortalEvent } from '../../src/types/events.js'
import { agentCli, drive, makeEnv, newLink, sleep, type Env, type NewLink } from '../helpers/portalEnv.js'
import { makeTmp } from '../helpers/tmpData.js'
import { httpRequest } from '../helpers/httpClient.js'

/** 端口上有任何 HTTP 响应（含 403/404）即为可达；连接被拒为不可达。 */
async function reachable(port: number): Promise<boolean> {
  try { await fetch('http://127.0.0.1:' + port + '/', { method: 'HEAD', signal: AbortSignal.timeout(2000) }); return true } catch { return false }
}
const FAST = { restartDelaysMs: [30], maxRestarts: 2, termTimeoutMs: 3000, readyTimeoutMs: 8000 }

/** 托管服务日志里每次启动记一行「启动（进程 N）」；测试经这条可观察的记录取进程号与启动次数。 */
async function starts(root: string): Promise<number[]> {
  const read = (f: string): Promise<string> => readFile(join(root, f), 'utf8').catch(() => '')
  const log = (await read('.preview-server.log.1')) + (await read('.preview-server.log'))
  return [...log.matchAll(/托管服务启动（进程 (\d+)）/g)].map((m) => Number(m[1]))
}
/** 最近一次启动的进程号；没有记录时抛错，免得 process.kill(0) 误杀整个进程组。 */
async function lastPid(root: string): Promise<number> {
  const pid = (await starts(root)).at(-1)
  if (!pid) throw new Error('日志里没有托管服务的启动记录')
  return pid
}

async function eventsLog(e: Env): Promise<string> { return readFile(join(e.cfg.data_dir, 'events.log'), 'utf8').catch(() => '') }

/** 建链接、等它转 active，并按代理的做法写好原型文件后用 register 登记。 */
async function linkWithPreview(e: Env): Promise<NewLink> {
  const l = await newLink(e)
  await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
  await mkdir(join(l.root, 'preview'), { recursive: true })
  await writeFile(join(l.root, 'preview', 'index.html'), '<h1>原型</h1>')
  const r = await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '说明'])
  assert.equal(r.code, 0, r.stderr)
  return l
}

describe('托管服务命令渲染', () => {
  const vars = { allow_cidrs: '10.0.0.0/8 192.168.0.0/16', preview_port: '7310', preview_dir: '/ws/a b;rm -rf x/preview' }
  test('{allow_cidrs} 单独成项时展开为多项；其余替换后仍是一项，不经 shell 拆分', () => {
    assert.deepEqual(renderCommand(['x', '--root', '{preview_dir}', '--port', '{preview_port}', '--allow-cidr', '{allow_cidrs}'], vars),
      ['x', '--root', '/ws/a b;rm -rf x/preview', '--port', '7310', '--allow-cidr', '10.0.0.0/8', '192.168.0.0/16'])
  })
  test('未知变量抛错', () => { assert.throws(() => renderCommand(['{nope}'], vars), /nope/) })
})

describe('场景清单的 hosted_service 校验', () => {
  async function load(extra: Record<string, unknown> | undefined): Promise<Map<string, unknown>> {
    const t = await makeTmp('hosted-manifest')
    try {
      const d = join(t.dir, 's1'); await mkdir(d, { recursive: true })
      const m = { name: 's1', title: 't', summary: 's', card: { description: '', artifacts: [], notes: [] }, params: [], workspace: { kind: 'empty-dir' }, ...(extra ?? {}) }
      await writeFile(join(d, 'scenario.json'), JSON.stringify(m))
      await writeFile(join(d, 'instruction.md'), 'x'); await writeFile(join(d, 'client.md'), 'x')
      return await loadScenarios(t.dir)
    } finally { await t.cleanup() }
  }
  test('未声明：行为不变', async () => { assert.equal((await load(undefined)).size, 1) })
  test('合法声明通过', async () => { assert.equal((await load({ hosted_service: { command: ['{node_path}', '{scenario_dir}/a.mjs', '{allow_cidrs}'] } })).size, 1) })
  test('command 不是非空字符串数组：拒绝', async () => {
    for (const bad of [{}, { command: [] }, { command: 'node x' }, { command: ['a', ''] }]) await assert.rejects(load({ hosted_service: bad }), /hosted_service\.command/)
  })
  test('未知模板变量：加载时拒绝', async () => { await assert.rejects(load({ hosted_service: { command: ['{token}'] } }), /unknown template variable \{token\}/) })
})

test('预览服务由门户托管：登记时起、回合结束后仍可访问、收回后端口释放', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: FAST } })
  try {
    const l = await newLink(e)
    await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
    await mkdir(join(l.root, 'preview'), { recursive: true })
    await writeFile(join(l.root, 'preview', 'index.html'), '<h1>原型</h1>')
    assert.equal(await reachable(l.port), false, '登记之前没有预览服务')
    // 代理在回合内只登记，不自己起服务；回合随后结束。
    e.fake.runCommands([async (c) => {
      const r = await agentCli(c.spec.cwd, ['register', '--kind', 'preview', '--title', '原型', '--note', '说明'])
      assert.equal(r.code, 0, r.stderr)
      assert.match(r.stdout, /reachable|可达|http/)
    }]).reply('原型好了')
    await fetch(e.client + l.base + '/say', { method: 'POST', body: '开始' })
    await drive(e, async () => (await e.api('GET', '/links/' + l.id)).json.artifacts?.length === 1, { what: '预览登记' })
    await drive(e, async () => !!(await fetch(e.client + l.base + '/messages?after=0&limit=50').then((r) => r.json()) as { messages: { text: string }[] }).messages.some((m) => m.text === '原型好了'), { what: '回合结束' })
    assert.equal(await reachable(l.port), true, '回合结束后预览仍可访问')
    assert.equal((await e.api('GET', '/links/' + l.id)).json.artifacts[0].reachable, true)
    const log = await readFile(join(l.root, '.preview-server.log'), 'utf8')
    assert.match(log, /原型预览服务已启动/)
    // 再登记一次沿用同一进程
    assert.equal((await starts(l.root)).length, 1)
    assert.equal((await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '再登记'])).code, 0)
    assert.equal((await starts(l.root)).length, 1, '再登记沿用同一进程，不再启动')
    // 收回：服务停止，端口释放
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    assert.equal(await reachable(l.port), false, '收回后端口已释放')
  } finally { await e.close() }
})

test('托管服务：不经 shell、环境变量最小、工作目录是工作区', { timeout: 60_000 }, async () => {
  process.env.PORTAL_TEST_SECRET = 'must-not-leak'
  const t = await makeTmp('hosted-env')
  const probe = join(t.dir, 'probe.mjs')
  const out = join(t.dir, 'out.json')
  await writeFile(probe, `import { writeFileSync } from 'node:fs'
import http from 'node:http'
writeFileSync(${JSON.stringify(out)}, JSON.stringify({ cwd: process.cwd(), env: Object.keys(process.env), argv: process.argv.slice(2) }))
http.createServer((q, s) => s.end('ok')).listen(Number(process.argv[process.argv.indexOf('--port') + 1]), '127.0.0.1')
`)
  const e = await makeEnv({ portal: { hosted: FAST, scenariosDir: await probeScenarios(t.dir, ['{node_path}', probe, '--port', '{preview_port}', '--allow-cidr', '{allow_cidrs}'])  } })
  try {
    const l = await newLink(e)
    await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
    await mkdir(join(l.root, 'preview'), { recursive: true })
    await e.portal.core.hosted.ensure((await e.portal.core.stores.links.get(l.id))!)
    const key: string = JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).agent_key
    const seen = JSON.parse(await readFile(out, 'utf8')) as { cwd: string; env: string[]; argv: string[] }
    assert.equal(await realpath(seen.cwd), await realpath(l.root))
    assert.ok(!seen.env.includes('PORTAL_TEST_SECRET'), '门户的环境变量不带进托管进程')
    assert.ok(seen.env.every((k) => ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'TZ', '__CF_USER_TEXT_ENCODING', 'PORTAL_AGENT_API', 'PORTAL_AGENT_KEY'].includes(k)), seen.env.join())
    assert.deepEqual(seen.argv.slice(0, 1), ['--port'])
    assert.ok(seen.env.includes('PORTAL_AGENT_API') && seen.env.includes('PORTAL_AGENT_KEY'), '接口地址与密钥经环境变量交给托管进程')
    assert.ok(!seen.argv.some((a) => a === key), '密钥不在命令行参数里')
    assert.ok(!(await readFile(join(l.root, '.preview-server.log'), 'utf8')).includes(key), '密钥不进日志')
  } finally { delete process.env.PORTAL_TEST_SECRET; await e.close(); await t.cleanup() }
})

/** 另建一份只含 prd 场景（换成探针命令）的场景目录。 */
async function probeScenarios(dir: string, command: string[]): Promise<string> {
  const base = join(dir, 'scenarios'); const d = join(base, 'prd')
  await mkdir(d, { recursive: true })
  const src = join(import.meta.dirname, '..', '..', 'scenarios', 'prd')
  const m = JSON.parse(await readFile(join(src, 'scenario.json'), 'utf8'))
  m.hosted_service = { command }
  await writeFile(join(d, 'scenario.json'), JSON.stringify(m))
  for (const f of ['instruction.md', 'client.md']) await writeFile(join(d, f), await readFile(join(src, f), 'utf8'))
  return base
}

test('托管服务意外退出：自动重启；连续超限：记 events.log 并通知管理员，冷却期内再登记不重起，冷却过后再登记才重新拉起', { timeout: 60_000 }, async () => {
  const COOLDOWN = 2500
  const e = await makeEnv({ portal: { hosted: { ...FAST, failCooldownMs: COOLDOWN } } })
  const alerts: PortalEvent[] = []
  e.portal.core.subscribe((x) => { if (x.type === 'alert') alerts.push(x) })
  try {
    const l = await linkWithPreview(e)
    const first = await lastPid(l.root)
    process.kill(first, 'SIGKILL')
    await drive(e, async () => { const p = await lastPid(l.root); return p !== first && await reachable(l.port) }, { what: '自动重启', stepMs: 10 })
    // 再杀两次：连续重启超过上限 2 次
    for (let i = 0; i < 2; i++) {
      const p = await lastPid(l.root)
      process.kill(p, 'SIGKILL')
      await drive(e, async () => !(await reachable(l.port)), { what: '退出', stepMs: 10 })
      await sleep(60)
    }
    await drive(e, () => alerts.some((a) => a.type === 'alert' && a.code === 'hosted_service_failed'), { what: '超限告警', stepMs: 10 })
    assert.equal(await reachable(l.port), false)
    const failedAt = Date.now()
    const events = (await e.portal.core.stores.events.read(l.id)).map((x) => x.kind)
    assert.ok(events.includes('hosted_service_gave_up'))
    const startsBefore = (await starts(l.root)).length
    // 冷却期内代理反复登记：不重起，登记照常返回、地址标为不可达。
    for (let i = 0; i < 3; i++) {
      const r = await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '重来'])
      assert.equal(r.code, 0, r.stderr)
      assert.match(r.stderr, /不可达/)
    }
    assert.equal(await reachable(l.port), false, '冷却期内不重起')
    assert.equal((await starts(l.root)).length, startsBefore)
    // 冷却过后再登记：重新拉起。
    await sleep(Math.max(0, COOLDOWN - (Date.now() - failedAt)) + 100)
    assert.equal((await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '冷却后'])).code, 0)
    assert.equal(await reachable(l.port), true)
  } finally { await e.close() }
})

test('预览目录被换成指向工作区外的符号链接：不起服务、宿主文件读不到、记告警', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: FAST } })
  const outside = await makeTmp('hosted-outside')
  try {
    await writeFile(join(outside.dir, 'secret.html'), '<h1>HOST-SECRET</h1>')
    const l = await newLink(e)
    await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
    await rm(join(l.root, 'preview'), { recursive: true, force: true })
    await symlink(outside.dir, join(l.root, 'preview'))
    const r = await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '说明'])
    assert.equal(r.code, 0, r.stderr)
    assert.equal(await reachable(l.port), false, '服务没有起来')
    assert.equal((await fetch('http://127.0.0.1:' + l.port + '/secret.html').then((x) => x.text()).catch(() => '')).includes('HOST-SECRET'), false)
    assert.deepEqual(await starts(l.root), [])
    assert.match(await eventsLog(e), /hosted_service_failed \| \S+ \|/)
    assert.ok((await e.portal.core.stores.events.read(l.id)).some((x) => x.kind === 'hosted_service_refused'))
  } finally { await e.close(); await outside.cleanup() }
})

test('服务运行中预览目录被换成指向工作区外的链接：意外退出后的重启也不再拉起', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: FAST } })
  const outside = await makeTmp('hosted-outside')
  try {
    const l = await linkWithPreview(e)
    const pid = await lastPid(l.root)
    await rm(join(l.root, 'preview'), { recursive: true, force: true })
    await symlink(outside.dir, join(l.root, 'preview'))
    process.kill(pid, 'SIGKILL')
    await drive(e, async () => (await e.portal.core.stores.events.read(l.id)).some((x) => x.kind === 'hosted_service_refused'), { what: '重启被拒', stepMs: 20 })
    assert.equal(await reachable(l.port), false)
    assert.equal((await starts(l.root)).length, 1, '没有再启动过')
  } finally { await e.close(); await outside.cleanup() }
})

test('日志文件被换成符号链接：不跟随写入，服务照常运行并记事件', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: FAST } })
  const outside = await makeTmp('hosted-logvictim')
  try {
    const victim = join(outside.dir, 'victim.txt')
    await writeFile(victim, 'ORIGINAL')
    const l = await newLink(e)
    await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
    await symlink(victim, join(l.root, '.preview-server.log'))
    await mkdir(join(l.root, 'preview'), { recursive: true })
    await writeFile(join(l.root, 'preview', 'index.html'), '<h1>原型</h1>')
    assert.equal((await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '说明'])).code, 0)
    assert.equal(await reachable(l.port), true, '日志写不进去不影响服务')
    assert.equal(await readFile(victim, 'utf8'), 'ORIGINAL', '链接指向的文件没有被写入')
    assert.ok((await e.portal.core.stores.events.read(l.id)).some((x) => x.kind === 'hosted_service_log_refused'))
  } finally { await e.close(); await outside.cleanup() }
})

test('日志超过上限时轮转成 .1，只留一份旧的', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: { ...FAST, logMaxBytes: 300 } } })
  try {
    const l = await linkWithPreview(e)
    for (let i = 0; i < 2; i++) {
      const pid = await lastPid(l.root)
      process.kill(pid, 'SIGKILL')
      await drive(e, async () => {
        const p = await lastPid(l.root)
        let alive = true
        try { process.kill(p, 0) } catch { alive = false }
        return p !== pid && alive && await reachable(l.port)
      }, { what: '重启', stepMs: 10 })
      await sleep(40)
    }
    assert.match(await readFile(join(l.root, '.preview-server.log.1'), 'utf8'), /托管服务/)
  } finally { await e.close() }
})

test('门户启动时拉起已登记预览的服务；门户退出时停掉全部托管服务', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: FAST } })
  try {
    const l = await linkWithPreview(e)
    await e.portal.core.hosted.stopAll() // 等同门户重启后进程不在
    assert.equal(await reachable(l.port), false)
    await e.portal.core.hosted.recover()
    assert.equal(await reachable(l.port), true, '启动恢复后预览可访问')
    await e.portal.stop()
    assert.equal(await reachable(l.port), false, '门户退出后端口释放')
  } finally { await e.close() }
})

test('工作区 agent.json 被换成指向别处：托管服务上报事件仍只发到门户真实的代理接口', { timeout: 60_000 }, async () => {
  const hits: string[] = []
  const evil = http.createServer((q, s) => { hits.push(q.method + ' ' + q.url); s.writeHead(200).end('{}') })
  await new Promise<void>((r) => evil.listen(0, '127.0.0.1', r))
  const t = await makeTmp('hosted-tamper')
  const serve = join(import.meta.dirname, '..', '..', 'scenarios', 'prd', 'tools', 'serve.mjs')
  const e = await makeEnv({ portal: { hosted: FAST, scenariosDir: await probeScenarios(t.dir, ['{node_path}', serve, '--root', '{preview_dir}', '--port', '{preview_port}', '--allow-cidr', '127.0.0.0/8', '--debounce-ms', '100']) } })
  try {
    const l = await newLink(e)
    await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
    await mkdir(join(l.root, 'preview'), { recursive: true })
    await copyFile(join(import.meta.dirname, '..', 'fixtures', 'dw-prd', 'proto.html'), join(l.root, 'preview', 'proto.html'))
    assert.equal((await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '说明'])).code, 0)
    // 受限代理能改写 .portal 里的文件：把接口地址换成别处。
    await writeFile(join(l.root, '.portal', 'agent.json'), JSON.stringify({ api: 'http://127.0.0.1:' + (evil.address() as AddressInfo).port, key: 'stolen', link_id: l.id, preview_port: l.port }))
    const base = 'http://127.0.0.1:' + l.port
    const head = await httpRequest('HEAD', base + '/proto.html')
    assert.equal(head.status, 200)
    const html = (await readFile(join(l.root, 'preview', 'proto.html'), 'utf8')).replace('"global":[]', '"global":[{"id":"g1","text":"改一下"}]')
    const saved = await httpRequest('POST', base + '/save', { headers: { 'content-type': 'text/html; charset=utf-8', referer: base + '/proto.html', 'if-match': head.headers['x-proto-version'] }, body: html })
    assert.equal(saved.status, 200)
    await drive(e, async () => e.fake.received.some((r) => r.text.includes('页面批注')) || (await e.portal.core.stores.queue.read(l.id)).some((i) => i.text.includes('页面批注')), { what: '事件到达门户', stepMs: 50 })
    await sleep(300)
    assert.deepEqual(hits, [], '被换掉的地址收不到任何请求')
  } finally { await new Promise<void>((r) => { evil.close(() => { r() }) }); await e.close(); await t.cleanup() }
})

test('预览目录不合格：连续多次 register 只发一条告警，链接事件每次都记', { timeout: 60_000 }, async () => {
  const e = await makeEnv({ portal: { hosted: FAST } })
  const outside = await makeTmp('hosted-outside')
  const alerts: PortalEvent[] = []
  e.portal.core.subscribe((x) => { if (x.type === 'alert' && x.code === 'hosted_service_failed') alerts.push(x) })
  try {
    const l = await newLink(e)
    await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
    await rm(join(l.root, 'preview'), { recursive: true, force: true })
    await symlink(outside.dir, join(l.root, 'preview'))
    for (let i = 0; i < 3; i++) assert.equal((await agentCli(join(l.root, 'repo'), ['register', '--kind', 'preview', '--title', '原型', '--note', '说明'])).code, 0)
    assert.equal(alerts.length, 1)
    assert.equal((await e.portal.core.stores.events.read(l.id)).filter((x) => x.kind === 'hosted_service_refused').length, 3)
    assert.equal((await eventsLog(e)).split('\n').filter((x) => x.includes('hosted_service_failed')).length, 1)
  } finally { await e.close(); await outside.cleanup() }
})

/** 起一个启动后立刻以指定退出码退出的托管服务，返回启动次数与链接事件种类。 */
async function exitingService(code: number): Promise<{ starts: number; kinds: string[]; alerts: number; again: number }> {
  const t = await makeTmp('hosted-exit')
  const probe = join(t.dir, 'probe.mjs')
  await writeFile(probe, 'process.exit(' + code + ')\n')
  const e = await makeEnv({ portal: { hosted: { ...FAST, restartDelaysMs: [20] }, scenariosDir: await probeScenarios(t.dir, ['{node_path}', probe]) } })
  const alerts: PortalEvent[] = []
  e.portal.core.subscribe((x) => { if (x.type === 'alert') alerts.push(x) })
  try {
    const l = await newLink(e)
    await drive(e, async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', l.id, 'link.json'), 'utf8')).status === 'active', { what: '链接就绪' })
    await mkdir(join(l.root, 'preview'), { recursive: true })
    await e.portal.core.hosted.ensure((await e.portal.core.stores.links.get(l.id))!)
    await sleep(500) // 若会退避重启，20 毫秒的间隔足够再起几次
    const kinds = (await e.portal.core.stores.events.read(l.id)).map((x) => x.kind)
    const first = (await starts(l.root)).length
    await e.portal.core.hosted.ensure((await e.portal.core.stores.links.get(l.id))!)
    await sleep(200)
    return { starts: first, kinds, alerts: alerts.length, again: (await starts(l.root)).length }
  } finally { await e.close(); await t.cleanup() }
}

test('托管服务以「链接已结束」退出码退出：不重启、不告警，记 hosted_service_link_ended', { timeout: 60_000 }, async () => {
  const r = await exitingService(LINK_ENDED_EXIT)
  assert.equal(r.starts, 1)
  assert.ok(r.kinds.includes('hosted_service_link_ended'))
  assert.ok(!r.kinds.includes('hosted_service_restart'))
  assert.equal(r.alerts, 0)
})

test('托管服务以「拒绝启动」退出码退出：不退避重启，按拒绝告警一次；冷却内再登记不重起', { timeout: 60_000 }, async () => {
  const r = await exitingService(SERVE_REFUSED_EXIT)
  assert.equal(r.starts, 1)
  assert.ok(r.kinds.includes('hosted_service_refused'))
  assert.ok(!r.kinds.includes('hosted_service_restart'))
  assert.equal(r.alerts, 1)
  assert.equal(r.again, 1, '冷却内再 ensure 不再启动')
})
