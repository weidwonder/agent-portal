import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, cp, mkdir, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { drive, http, makeEnv, newLink, prdRequest, type Env, type NewLink } from '../helpers/portalEnv.js'

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false)
const disk = async (e: Env, id: string): Promise<any> => JSON.parse(await readFile(join(e.cfg.data_dir, 'links', id, 'link.json'), 'utf8'))
const upload = (e: Env, l: NewLink, name: string, body: string) => http(e.client, 'PUT', l.base + '/upload?name=' + encodeURIComponent(name), { body })
const sendFile = (e: Env, l: NewLink, name: string, body: string) =>
  http(e.agentBase, 'PUT', '/agent/files?name=' + encodeURIComponent(name), { headers: { authorization: 'Bearer ' + l.key }, body })
const say = (e: Env, l: NewLink, text: string) => http(e.client, 'POST', l.base + '/say', { body: text })
const plain = (over: Record<string, unknown> = {}) => ({ scenario: 'plain', params: {}, exclude_paths: [], ...over })

test('往来文件落到项目目录的 .tmp/transfer/<日期-备注名-链接id>/{收到,发出}，同名不覆盖（追加序号），data/ 里不留本体', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const t = (await disk(e, l.id)).workspace.transfer
    const proj = await realpath(e.project)
    assert.equal(t.root, proj)
    assert.match(t.dir.slice((proj + '/.tmp/transfer/').length), new RegExp('^\\d{8}-产品经理甲-' + l.id + '$'))
    assert.equal(t.in, join(t.dir, '收到')); assert.equal(t.out, join(t.dir, '发出'))
    assert.equal((await stat(join(proj, '.tmp', 'transfer'))).mode & 0o777, 0o700)
    const a1 = await upload(e, l, 'a.txt', 'one'); const a2 = await upload(e, l, 'a.txt', 'two')
    assert.equal(a1.status, 200, a1.text); assert.equal(a2.status, 200, a2.text)
    assert.deepEqual((await readdir(t.in)).sort(), ['a-2.txt', 'a.txt'])
    assert.equal(await readFile(join(t.in, 'a.txt'), 'utf8'), 'one'); assert.equal(await readFile(join(t.in, 'a-2.txt'), 'utf8'), 'two')
    const o1 = await sendFile(e, l, 'out.md', '# one'); const o2 = await sendFile(e, l, 'out.md', '# two')
    assert.equal(o1.status, 200, o1.text); assert.equal(o2.status, 200, o2.text)
    assert.deepEqual((await readdir(t.out)).sort(), ['out-2.md', 'out.md'])
    assert.ok(!(await exists(join(e.cfg.data_dir, 'links', l.id, 'files'))) || (await readdir(join(e.cfg.data_dir, 'links', l.id, 'files'))).length === 0, 'data/ 里没有本体')
    assert.deepEqual(await readdir(join(l.root, 'inbox')), [], '工作区 inbox 里也没有')
    // 对方下载按记录的新位置取文件
    const dl1 = await http(e.client, 'GET', l.base + '/files/' + o1.json.id + '/out.md'); const dl2 = await http(e.client, 'GET', l.base + '/files/' + o2.json.id + '/out.md')
    assert.equal(dl1.text, '# one'); assert.equal(dl2.text, '# two')
    // 管理台详情给出实际位置，下载与压缩包照旧
    const d = (await e.api('GET', '/links/' + l.id)).json
    assert.equal(d.files_dir, t.dir)
    const rec = d.files.find((f: { name: string; direction: string }) => f.name === 'out.md' && f.direction === 'agent_to_client')
    const adl = await fetch(e.admin + '/admin/api/links/' + l.id + '/files/' + rec.id, { headers: { cookie: await cookieOf(e) } })
    assert.equal(adl.status, 200); assert.equal(await adl.text(), '# one')
    const zip = await fetch(e.admin + '/admin/api/links/' + l.id + '/files.zip', { headers: { cookie: await cookieOf(e) } })
    assert.equal(zip.status, 200); assert.equal(Buffer.from(await zip.arrayBuffer()).subarray(0, 2).toString(), 'PK')
  } finally { await e.close() }
})

async function cookieOf(e: Env): Promise<string> {
  const { PASSWORD } = await import('../helpers/portalEnv.js')
  const r = await fetch(e.admin + '/admin/api/login', { method: 'POST', headers: { origin: e.admin, 'content-type': 'application/json' }, body: JSON.stringify({ password: PASSWORD }) })
  return (r.headers.get('set-cookie') ?? '').split(';')[0]
}

test('同内容重复上传只存一份、记录标重复；任务书里的附件路径是「收到」里的绝对路径；删除共用本体要等最后一条', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const t = (await disk(e, l.id)).workspace.transfer
    const a = await upload(e, l, 'a.txt', 'same'); const b = await upload(e, l, 'b.txt', 'same')
    assert.equal(b.json.dup_of, a.json.id)
    assert.deepEqual(await readdir(t.in), ['a.txt'])
    e.fake.reply('好的')
    const r = await http(e.client, 'POST', l.base + '/say?files=' + a.json.id + ',' + b.json.id, { body: '看附件' })
    assert.equal(r.status, 200)
    await drive(e, () => e.fake.received.length > 0, { what: '起会话' })
    assert.ok(e.fake.received[0].text.includes('（附件）' + join(t.in, 'a.txt')), e.fake.received[0].text)
    assert.ok(e.fake.received[0].text.includes('（与已有文件相同）'))
    assert.equal((await e.api('DELETE', '/links/' + l.id + '/files/' + a.json.id)).status, 200)
    assert.ok(await exists(join(t.in, 'a.txt')), 'b 还共用着本体')
    assert.equal((await e.api('DELETE', '/links/' + l.id + '/files/' + b.json.id)).status, 200)
    assert.ok(!(await exists(join(t.in, 'a.txt'))))
  } finally { await e.close() }
})

test('超长回复转成的 reply-N.md 落「发出」，对方可下载', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const t = (await disk(e, l.id)).workspace.transfer
    e.fake.reply('甲'.repeat(30_000)); await say(e, l, '写长一点')
    await drive(e, async () => (await readdir(t.out)).includes('reply-1.md'), { what: '超长回复转文件' })
    assert.equal((await readFile(join(t.out, 'reply-1.md'), 'utf8')).length, 30_000)
    const msgs = (await http(e.client, 'GET', l.base + '/messages?after=0&limit=50')).json.messages
    const withFile = msgs.find((m: { files: unknown[] }) => m.files.length > 0)
    assert.equal((await http(e.client, 'GET', l.base + '/files/' + withFile.files[0].id + '/reply-1.md')).bytes.length, Buffer.byteLength('甲'.repeat(30_000)))
  } finally { await e.close() }
})

test('代理会话的只读范围含该链接的 transfer 目录，不含整个 transfer_dir 与项目目录', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const t = (await disk(e, l.id)).workspace.transfer
    e.fake.reply('好的'); await say(e, l, '开始')
    await drive(e, () => e.fake.received.length > 0, { what: '起会话' })
    const ro = e.fake.received[0].spec!.confine_ro
    assert.ok(ro.includes(t.dir), ro.join('\n'))
    assert.ok(!ro.includes(t.root) && !ro.includes(join(t.root, '.tmp')) && !ro.includes(join(t.root, '.tmp', 'transfer')))
    assert.ok(!e.fake.received[0].spec!.confine_rw.includes(t.dir), '只读，不可写')
  } finally { await e.close() }
})

test('链接清理工作区时不删 transfer 目录里的文件（归档），工作区照删', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const t = (await disk(e, l.id)).workspace.transfer
    await upload(e, l, 'keep.txt', 'archive'); await sendFile(e, l, 'out.md', '# out')
    assert.equal((await e.api('POST', '/links/' + l.id + '/revoke')).status, 200)
    await e.portal.core.stores.links.update(l.id, (x) => { x.cleanup_at = new Date(e.clock.now().getTime() - 1000).toISOString() })
    await drive(e, async () => (await disk(e, l.id)).status === 'cleaned', { stepMs: 60_000, what: '清理' })
    assert.ok(!(await exists(l.root)), '工作区已删')
    assert.equal(await readFile(join(t.in, 'keep.txt'), 'utf8'), 'archive')
    assert.equal(await readFile(join(t.out, 'out.md'), 'utf8'), '# out')
  } finally { await e.close() }
})

test('旧链接与没有目录参数的场景：往来文件照旧在门户 data/，对方下载与详情位置照旧', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e, plain())
    const link = await disk(e, l.id)
    assert.equal(link.workspace.transfer, undefined)
    const up = await upload(e, l, 'a.txt', 'AAA'); assert.equal(up.status, 200)
    const o = await sendFile(e, l, 'out.md', '# out'); assert.equal(o.status, 200)
    const filesDir = join(e.cfg.data_dir, 'links', l.id, 'files')
    assert.ok(await exists(join(filesDir, o.json.id + '-out.md')))
    assert.equal((await readdir(join(l.root, 'inbox'))).length, 1)
    assert.equal((await http(e.client, 'GET', l.base + '/files/' + o.json.id + '/out.md')).text, '# out')
    assert.equal((await e.api('GET', '/links/' + l.id)).json.files_dir, filesDir)
    // 链接记录里没有 path 的旧文件记录（升级前写的）：仍按 data 里的存档副本取
    const recs = (await e.api('GET', '/links/' + l.id)).json.files
    assert.ok(recs.every((f: { path?: string }) => f.path === undefined))
  } finally { await e.close() }
})

test('往来目录不可用时上传明确报错、不回落到 data/：「收到」被换成指向外部的符号链接', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const t = (await disk(e, l.id)).workspace.transfer
    const outside = join(e.tmp.dir, 'outside'); await mkdir(outside)
    await rm(t.in, { recursive: true }); await symlink(outside, t.in)
    const r = await upload(e, l, 'x.txt', 'X')
    assert.equal(r.status, 507); assert.equal(r.json.error, 'transfer_unavailable')
    assert.ok(!r.text.includes(e.project), '不向对方暴露路径')
    assert.deepEqual(await readdir(outside), [])
    assert.ok(!(await exists(join(e.cfg.data_dir, 'links', l.id, 'files'))) || (await readdir(join(e.cfg.data_dir, 'links', l.id, 'files'))).length === 0)
    assert.match(await readFile(join(e.cfg.data_dir, 'links', l.id, 'events.jsonl'), 'utf8'), /transfer_error/)
    // 代理发文件同样明确报错
    const s = await sendFile(e, l, 'o.md', 'O'); assert.equal(s.status, 507)
    assert.deepEqual(await readdir(outside), [])
  } finally { await e.close() }
})

test('往来目录被删除后上传时重建（目录存在性在写入时再核对）', async () => {
  const e = await makeEnv()
  try {
    const l = await newLink(e)
    const t = (await disk(e, l.id)).workspace.transfer
    await rm(t.dir, { recursive: true })
    assert.equal((await upload(e, l, 'x.txt', 'X')).status, 200)
    assert.equal(await readFile(join(t.in, 'x.txt'), 'utf8'), 'X')
    await rm(t.root, { recursive: true })
    const r = await upload(e, l, 'y.txt', 'Y')
    assert.equal(r.status, 507, '项目目录没了：明确报错，不回落')
  } finally { await e.close() }
})

test('项目是 git 仓库且 .gitignore 没忽略 .tmp/ 时，链接记录标出 git_unignored；忽略后不标', async () => {
  const e = await makeEnv()
  try {
    const a = await newLink(e)
    assert.equal((await disk(e, a.id)).workspace.transfer.git_unignored, true)
    assert.equal(a.link.workspace.transfer.git_unignored, true, '建链接响应里同样带出，完成页据此提示')
    await writeFile(join(e.project, '.gitignore'), '.tmp/\n')
    const b = await newLink(e)
    assert.equal((await disk(e, b.id)).workspace.transfer.git_unignored, undefined)
  } finally { await e.close() }
})

test('场景 transfer_dir 指向不存在的目录或门户 data 目录：链接停在准备失败并给出原因码，不建任何目录', async () => {
  for (const [dir, code] of [['/nonexistent-transfer-root-xyz', 'transfer_dir_invalid'], ['DATA', 'transfer_dir_forbidden']] as const) {
    const sc = await (await import('../helpers/tmpData.js')).makeTmp('scen')
    try {
      await cp(join(import.meta.dirname, '..', '..', 'scenarios', 'prd'), join(sc.dir, 'prd'), { recursive: true })
      const e = await makeEnv({ portal: { scenariosDir: sc.dir } })
      try {
        const mf = join(sc.dir, 'prd', 'scenario.json')
        const m = JSON.parse(await readFile(mf, 'utf8')); m.transfer_dir = dir === 'DATA' ? e.cfg.data_dir : dir
        await writeFile(mf, JSON.stringify(m))
        assert.equal((await e.portal.reload()).ok, true)
        const r = await e.api('POST', '/links', prdRequest())
        assert.equal(r.status, 201, r.text)
        assert.equal(r.json.link.status, 'prepare_failed'); assert.equal(r.json.link.prepare_error, code)
        if (dir === 'DATA') assert.ok(!(await exists(join(e.cfg.data_dir, '.tmp'))))
      } finally { await e.close() }
    } finally { await sc.cleanup() }
  }
})
