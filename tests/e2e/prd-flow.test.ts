import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { access, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { git } from '../helpers/gitFixture.js'
import { agentCli, drive, http, makeEnv, prdRequest } from '../helpers/portalEnv.js'
import type { FakeTurnContext } from '../../src/runner/fake.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)
const sha = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex')

// AC-043：一条 PRD 链接从建链接到收回清理的全流程（假运行器 + 真实代理命令 + 真实监听端口），每个环节断言中间产物。
test('AC-043 PRD 链接全流程', { timeout: 120_000 }, async () => {
  const e = await makeEnv()
  const preview = createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>proto</h1>') })
  try {
    // ── 1 建链接：克隆排除、端口、入口文档（人 / AI 各一份）
    const created = await e.api('POST', '/links', prdRequest())
    assert.equal(created.status, 201, created.text)
    const id: string = created.json.link.id
    const disk = async () => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
    const link0 = await disk()
    const token: string = link0.token; const key: string = link0.agent_key; const tag: string = link0.envelope_tag
    const root = join(e.cfg.data_dir, 'workspaces', id)
    assert.ok(!(await exists(join(root, 'repo', '.env'))))
    await new Promise<void>((ok) => preview.listen(link0.preview_port, '127.0.0.1', ok))

    const human = await http(e.client, 'GET', '/l/' + token, { headers: { accept: 'text/html,application/xhtml+xml', 'sec-fetch-dest': 'document', 'user-agent': 'Mozilla' } })
    assert.match(human.headers.get('content-type') ?? '', /text\/html/)
    assert.ok(human.text.includes('请打开此链接，按照其中的指导帮助我完成任务：' + e.cfg.public_base + '/l/' + token))
    assert.ok(human.text.includes('?format=md'))
    const ai = await http(e.client, 'GET', '/l/' + token, { headers: { 'user-agent': 'curl/8' } })
    assert.match(ai.headers.get('content-type') ?? '', /text\/markdown/)
    assert.ok(ai.text.includes('curl.exe') && ai.text.includes(e.cfg.public_base + '/l/' + token + '/say'))
    assert.ok(!/<(html|head|body|div|p|script|h1)\b/i.test(ai.text) && !ai.text.includes('{{'))
    assert.ok(!ai.text.includes(key) && !ai.text.includes(tag), '入口文档不含代理密钥与暗号')
    const reqs = await e.api('GET', '/links/' + id + '/requests')
    assert.deepEqual(reqs.json.map((r: { verdict: string }) => r.verdict), ['human', 'ai'])
    assert.ok(reqs.json.every((r: { headers: Record<string, string>; path: string }) => !('cookie' in r.headers) && r.path === '/l/<token>'))
    assert.equal((await disk()).client.ip, undefined, '入口页请求不记 IP')

    // ── 2 对方报到、发话；首条消息才起会话
    assert.equal((await http(e.client, 'POST', '/l/' + token + '/hello', { body: 'host=PC-ZHANG' })).status, 204)
    assert.equal(e.fake.received.length, 0)
    const previewPort: number = link0.preview_port
    const outFile = join(root, 'out', 'prd.md')
    e.fake
      .writeFile('repo/docs/prd.md', 'PRD v1\n')
      .writeFile('repo/README.md', '# demo changed\n')
      .writeFile('out/prd.md', 'PRD v1 content\n')
      .runCommands([
        async (c: FakeTurnContext) => { const r = await agentCli(c.spec.cwd, ['register', '--kind', 'preview', '--title', '原型', '--note', '点击体验']); assert.equal(r.code, 0, r.stderr) },
        async (c: FakeTurnContext) => { const r = await agentCli(c.spec.cwd, ['send-file', outFile, '--note', 'PRD 初稿']); assert.equal(r.code, 0, r.stderr) },
      ])
      .reply('已写好 PRD 与原型', { afterMs: 600_000 })
    const say1 = await http(e.client, 'POST', '/l/' + token + '/say', { body: '我想加一个导出按钮' })
    assert.equal(say1.status, 200, say1.text)
    await drive(e, () => e.fake.received.length >= 1, { what: '会话启动' })
    const start = e.fake.received[0]
    assert.equal(start.kind, 'start')
    // 任务书：通用说明（含暗号）+ 场景 instruction + 首批消息；不含令牌、守则正文
    assert.ok(start.text.includes(tag) && start.text.includes('PRD 与原型') && start.text.includes('我想加一个导出按钮'))
    assert.ok(start.text.includes('[对方·' + tag))
    assert.ok(!start.text.includes(token) && !start.text.includes(key))
    assert.ok(!start.text.includes((await readFile(join(e.cfg.data_dir, 'guard', 'guard.md'), 'utf8')).slice(0, 40)))
    assert.ok(start.text.includes('serve.mjs --root ' + join(root, 'preview') + ' --port ' + previewPort))
    const spec = start.spec!
    assert.deepEqual(spec.confine_rw, [root]); assert.equal(spec.cwd, join(root, 'repo'))
    assert.ok(spec.confine_ro.includes(e.cfg.skills_dir) && spec.confine_ro.some((p) => p.endsWith('/agent-cli')) && spec.confine_ro.some((p) => p.endsWith('/scenarios/prd/tools')))
    assert.deepEqual(spec.allow_inbound, e.cfg.inbound.cidrs.map((c) => previewPort + '@' + c))
    assert.equal(spec.model, 'sonnet'); assert.ok(spec.seat)
    assert.equal(spec.guard_file, join(e.cfg.data_dir, 'guard', 'guard.md')); assert.equal(spec.global_file, join(e.cfg.data_dir, 'guard', 'global.md'))
    assert.equal(await readFile(spec.task_file, 'utf8'), start.text, '任务书落盘副本与发送文本一致')
    assert.equal((await disk()).client.ip, '127.0.0.1'); assert.equal((await disk()).client.host_name, 'PC-ZHANG')

    // ── 3 登记预览与发文件（回合在跑时完成）；回合在跑时外部事件与第二句话入队
    await drive(e, async () => { const d = (await e.api('GET', '/links/' + id)).json; return d.artifacts.length === 1 && d.files.length === 1 }, { what: '预览登记与发文件' })
    const detail1 = (await e.api('GET', '/links/' + id)).json
    assert.equal(detail1.artifacts[0].url, 'http://127.0.0.1:' + previewPort + '/')
    assert.equal(detail1.artifacts[0].reachable, true)
    assert.equal(detail1.display_status, 'work')
    assert.equal(detail1.files.length, 1); assert.equal(detail1.files[0].direction, 'agent_to_client')
    assert.equal((await http(e.client, 'POST', '/l/' + token + '/say', { body: '再加一句：按钮放右上角' })).status, 200)
    const ev = await http(e.agentBase, 'POST', '/agent/events', { headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ title: '页面批注', text: '原型有新的页面写回', dedupe_key: 'annot' }) })
    assert.equal(ev.status, 202); assert.deepEqual(ev.json, { queued: true, merged: false })
    const ev2 = await http(e.agentBase, 'POST', '/agent/events', { headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ title: '页面批注', text: '又有新批注', dedupe_key: 'annot' }) })
    assert.deepEqual(ev2.json, { queued: true, merged: true })
    assert.equal(e.fake.received.length, 1, '回合在跑，不发送')
    e.fake.reply('批注已处理')
    await e.clock.advance(600_000) // 第一回合结束
    const readAll = async (): Promise<any[]> => (await http(e.client, 'GET', '/l/' + token + '/messages?after=0&limit=200')).json.messages
    await drive(e, async () => (await readAll()).some((m: { text: string }) => m.text === '已写好 PRD 与原型'), { what: '第一回合的回复' })
    const first = { messages: await readAll() }
    const texts = first.messages.map((m: { role: string; text: string }) => m.role + ':' + m.text)
    assert.ok(!texts.some((t: string) => t.includes('我想加一个导出按钮')), '自己的发话不回显')
    const link1 = (await e.portal.core.stores.links.get(id))!
    const peerView = await e.portal.client.messages(link1, 0, 200, { ip: '10.9.9.9' }) // 另一台电脑的视角
    assert.ok(peerView.messages.some((m) => m.role === 'peer' && m.text === '我想加一个导出按钮'))
    const agentMsgs = first.messages.filter((m: { role: string }) => m.role === 'agent')
    assert.ok(agentMsgs.some((m: { text: string }) => m.text === '已写好 PRD 与原型'), texts.join('|'))
    const fileMsg = agentMsgs.find((m: { files: unknown[] }) => m.files.length === 1)
    assert.equal(fileMsg.text, 'PRD 初稿')
    const dl = await http(e.client, 'GET', '/l/' + token + fileMsg.files[0].url)
    assert.equal(dl.status, 200); assert.equal(sha(dl.bytes), sha('PRD v1 content\n'))
    assert.match(dl.headers.get('content-disposition') ?? '', /attachment/)
    await drive(e, () => e.fake.received.length >= 2, { what: '合并后的第二次发送' })
    const merged = e.fake.received[1]
    assert.equal(merged.kind, 'send')
    assert.ok(merged.text.includes('[对方·' + tag) && merged.text.includes('按钮放右上角'))
    assert.ok(merged.text.includes('[系统·' + tag + ' · 外部事件 · 页面批注] 又有新批注'), merged.text)
    assert.equal(merged.text.split('外部事件').length - 1, 1, '同去重键的事件合并为一条')
    await drive(e, async () => (await e.api('GET', '/links/' + id)).json.display_status === 'talk', { what: '第二回合结束' })

    // ── 4 求助：等待语、管理员答复、代理拿到答案与等待期间对方的新话
    let askOut = { stdout: '', stderr: '', code: -1 }
    e.fake.runCommands([async (c: FakeTurnContext) => {
      const f = join(c.spec.cwd, 'ask.json')
      await writeFile(f, JSON.stringify({
        reason: '登录方式不确定', verb: '确认', matter: '是否要做登录', background: '导出按钮是否需要登录', tried: ['读了现有代码'],
        questions: [{ header: '登录', question: '导出是否需要登录？', kind: 'single', options: [{ label: '需要登录', description: '登录后可用' }, { label: '不需要', description: '直接可用' }] }],
      }))
      askOut = await agentCli(c.spec.cwd, ['ask', '--file', 'ask.json'])
    }]).reply('按你的答复处理')
    await http(e.client, 'POST', '/l/' + token + '/say', { body: '这里要不要登录？' })
    await drive(e, async () => (await e.api('GET', '/asks?status=pending')).json.length === 1, { what: '求助出现' })
    const pending = (await e.api('GET', '/asks?status=pending')).json[0]
    assert.equal(pending.link_label, '产品经理甲'); assert.equal(pending.origin, 'agent')
    const holds = (await readAll()).filter((m: { text: string }) => m.text.startsWith('稍等，因为'))
    assert.equal(holds.length, 1); assert.equal(holds[0].text, '稍等，因为登录方式不确定，我在请小王确认是否要做登录。')
    assert.equal((await http(e.client, 'POST', '/l/' + token + '/say', { body: '等你们确认' })).status, 200)
    const ans = await e.api('POST', '/asks/' + pending.id + '/answer', { answers: [{ index: 0, selected: ['需要登录'] }] })
    assert.equal(ans.status, 200, ans.text)
    await drive(e, () => askOut.code === 0, { what: 'ask 命令返回' })
    assert.ok(askOut.stdout.includes('需要登录'), askOut.stdout)
    assert.ok(askOut.stdout.includes('等你们确认'), '答复带上等待期间对方的新消息')
    await drive(e, async () => (await e.api('GET', '/links/' + id)).json.display_status === 'talk', { what: '求助回合结束' })
    assert.equal((await e.api('GET', '/asks?status=history')).json.length, 1)

    // ── 5 接管与交还
    const before = e.fake.received.length
    assert.equal((await e.api('POST', '/links/' + id + '/takeover', {})).status, 200)
    assert.equal((await disk()).mode, 'manual')
    await http(e.client, 'POST', '/l/' + token + '/say', { body: '接管期间我说的话' })
    assert.equal((await e.api('POST', '/links/' + id + '/say', { text: '你好，我是真人' })).status, 200)
    await e.clock.advance(5000)
    assert.equal(e.fake.received.length, before, '接管期间对方的话不发给代理')
    const seen = await readAll()
    const adminMsg = seen.find((m: { text: string }) => m.text === '你好，我是真人')
    assert.equal(adminMsg.role, 'agent', '对方侧看不到管理员标记')
    assert.deepEqual(Object.keys(adminMsg).sort(), Object.keys(seen.find((m: { text: string }) => m.text === '已写好 PRD 与原型')).sort())
    const rp = await e.api('GET', '/links/' + id + '/release-preview')
    assert.equal(rp.json.count, 2); assert.ok(rp.json.summary.includes('接管期间我说的话') && rp.json.summary.includes('你好，我是真人'))
    e.fake.reply('同步已读')
    assert.equal((await e.api('POST', '/links/' + id + '/release', { note: '继续做原型' })).status, 200)
    await drive(e, () => e.fake.received.length > before, { what: '同步消息发出' })
    const sync = e.fake.received[before].text
    assert.ok(sync.includes('管理员接管期间的往来（共 2 条），仅同步') && sync.includes('接管期间我说的话') && sync.includes('你好，我是真人') && sync.includes('继续做原型'), sync)
    await drive(e, async () => (await e.api('GET', '/links/' + id)).json.session.turns >= 4, { what: '同步回合结束' })
    const after = await readAll()
    assert.ok(!after.some((m: { text: string }) => m.text === '同步已读'), '对同步的回复不转给对方')
    assert.equal((await disk()).mode, 'auto')

    // ── 6 合回源仓库：合回要求会话已停，先收回；代理在克隆里改动，管理员确认清单后拿到新分支
    assert.equal((await e.api('POST', '/links/' + id + '/revoke')).status, 200)
    await rm(join(root, 'repo', 'docs', 'a.md'))
    const mp = (await e.api('GET', '/links/' + id + '/merge-preview')).json
    const byPath = Object.fromEntries(mp.files.map((f: { path: string; status: string; is_doc: boolean }) => [f.path, f]))
    assert.equal(byPath['docs/prd.md'].status, 'added'); assert.equal(byPath['docs/prd.md'].is_doc, true)
    assert.equal(byPath['README.md'].status, 'modified'); assert.equal(byPath['docs/a.md'].status, 'deleted')
    assert.ok(!('.env' in byPath) && !('docs/secret/x.md' in byPath), '被排除的路径不进清单')
    assert.match(mp.merge_hint, /改动清单/)
    const headBefore = (await git(e.project, 'rev-parse', 'HEAD')).trim()
    assert.equal((await e.api('POST', '/links/' + id + '/merge-back', { digest: 'f'.repeat(64) })).status, 409)
    const mb = await e.api('POST', '/links/' + id + '/merge-back', { digest: mp.digest })
    assert.equal(mb.status, 200, mb.text); assert.equal(mb.json.branch, 'portal/' + id)
    assert.equal((await git(e.project, 'show', mb.json.branch + ':docs/prd.md')), 'PRD v1\n')
    assert.equal((await git(e.project, 'rev-parse', 'HEAD')).trim(), headBefore)
    assert.equal((await git(e.project, 'status', '--porcelain')).trim(), '')

    // ── 7 收回后的状态、撤销、延期、到期、清理
    const gone = await http(e.client, 'GET', '/l/' + token + '/messages')
    assert.equal(gone.status, 410)
    assert.equal((await e.fake.poll(e.fake.received[0].spec ? { kind: 'fake', name: (await disk()).agent.session_name } : { kind: 'fake', name: '' })).state, 'gone', '收回后会话已停')
    assert.equal((await e.api('POST', '/links/' + id + '/restore')).status, 200)
    assert.equal((await http(e.client, 'GET', '/l/' + token + '/messages')).status, 200)
    assert.equal((await e.api('POST', '/links/' + id + '/extend', { days: 7 })).status, 200)
    const ttl = await disk()
    // 把到期时间拨到过去，让兜底定时器执行到期：会话 stop、410、工作区保留
    await e.portal.core.stores.links.update(id, (l) => { l.expires_at = new Date(e.clock.now().getTime() - 1000).toISOString() })
    await drive(e, async () => (await disk()).status === 'expired', { stepMs: 60_000, what: '到期执行' }); assert.ok(ttl.expires_at)
    assert.equal((await http(e.client, 'GET', '/l/' + token + '/messages')).status, 410)
    assert.ok(await exists(join(root, 'repo')))
    // 保留期满：清理工作区、释放端口，存档与往来文件仍在
    await e.portal.core.stores.links.update(id, (l) => { l.cleanup_at = new Date(e.clock.now().getTime() - 1000).toISOString() })
    await drive(e, async () => (await disk()).status === 'cleaned', { stepMs: 60_000, what: '清理执行' })
    assert.ok(!(await exists(root)))
    assert.deepEqual(Object.keys(JSON.parse(await readFile(join(e.cfg.data_dir, 'ports.json'), 'utf8'))), [])
    const final = (await e.api('GET', '/links/' + id)).json
    assert.ok(final.messages.length >= 10); assert.equal(final.files.length, 1)
    assert.ok(await exists(join(e.cfg.data_dir, 'links', id, 'files')))
    assert.equal((await http(e.client, 'GET', '/l/' + token + fileMsg.files[0].url)).status, 410)

    // ── 8 全程没有令牌与代理密钥落进日志、事件与任务书
    const secrets = [token, key]
    const scan = [join(e.cfg.data_dir, 'events.log'), join(e.cfg.data_dir, 'links', id, 'events.jsonl'), spec.task_file]
    for (const f of scan) { const t = await readFile(f, 'utf8').catch(() => ''); for (const s of secrets) assert.ok(!t.includes(s), f + ' 含机密') }
    assert.ok((await readdir(join(e.cfg.data_dir, 'links', id))).includes('task.md'))
  } finally { preview.close(); await e.close() }
})
