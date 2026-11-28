import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir, lstat, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { FakeClock } from '../helpers/fakeClock.js'
import { makeTmp } from '../helpers/tmpData.js'
import { makeGitRepo, makeSensitiveRepo } from '../helpers/gitFixture.js'
import { httpRequest } from '../helpers/httpClient.js'
import { createStubWorld, stubClientFacade, stubAgentFacade, stubAdminFacade } from '../helpers/stubFacades.js'
import { sampleLink } from '../helpers/sampleLink.js'

test('FakeClock：advance 按时间顺序触发定时器，sleep 在到点时返回', async () => {
  const c = new FakeClock(new Date('2026-01-01T00:00:00Z'))
  const log: string[] = []
  c.setTimer(() => log.push('b'), 2000); c.setTimer(() => log.push('a'), 1000)
  const cancel = c.setTimer(() => log.push('x'), 1500); cancel()
  let slept = false; void c.sleep(3000).then(() => { slept = true })
  await c.advance(2500)
  assert.deepEqual(log, ['a', 'b']); assert.equal(slept, false)
  await c.advance(500)
  assert.equal(slept, true)
  assert.equal(c.now().toISOString(), '2026-01-01T00:00:03.000Z')
})

test('FakeClock：定时器回调里再设定时器，在同一次 advance 内到点也会触发', async () => {
  const c = new FakeClock(); const log: number[] = []
  c.setTimer(() => { log.push(1); c.setTimer(() => log.push(2), 500) }, 500)
  await c.advance(1000)
  assert.deepEqual(log, [1, 2])
})

test('makeTmp：目录建在仓库 .tmp 下，cleanup 删除', async () => {
  const t = await makeTmp('x')
  assert.ok(t.dir.includes('/.tmp/'), t.dir)
  await t.cleanup()
  await assert.rejects(lstat(t.dir))
})

test('gitFixture：普通仓库与含敏感文件、符号链接的仓库', async () => {
  const t = await makeTmp('git')
  try {
    const r = await makeGitRepo(join(t.dir, 'r'), { 'a.md': 'x', 'sub/b.md': 'y' })
    assert.deepEqual((await readdir(r)).sort(), ['.git', 'a.md', 'sub'])
    const s = await makeSensitiveRepo(join(t.dir, 's'))
    for (const n of ['.env', 'a.pem', 'id_rsa_x', 'credentials.json', 'b.p12']) assert.ok(await lstat(join(s.path, n)))
    assert.ok(await lstat(join(s.path, '.secrets', 'k')))
    assert.ok((await lstat(join(s.path, 'link-out'))).isSymbolicLink())
    assert.equal(await readlink(join(s.path, 'link-out')), s.outsideDir)
    assert.equal(await readFile(join(s.outsideDir, 'keep.txt'), 'utf8'), 'keep')
  } finally { await t.cleanup() }
})

test('httpClient：返回状态、头与文本，支持请求体', async () => {
  const srv = createServer((q, r) => { let b = ''; q.on('data', (d) => { b += d }); q.on('end', () => { r.writeHead(201, { 'x-a': '1' }); r.end(q.method + ':' + b) }) })
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok))
  try {
    const port = (srv.address() as { port: number }).port
    const res = await httpRequest('POST', 'http://127.0.0.1:' + port + '/x', { body: '你好' })
    assert.equal(res.status, 201); assert.equal(res.headers['x-a'], '1'); assert.equal(res.text, 'POST:你好')
  } finally { srv.close() }
})

test('stubFacades：内存实现可按令牌解析、收发与登记', async () => {
  const link = sampleLink({ token: 'TTTTTTTTTTTTTTTT', agent_key: 'k'.repeat(64) })
  const world = createStubWorld({ links: [link] })
  const client = stubClientFacade(world)
  assert.ok('link' in await client.resolve('TTTTTTTTTTTTTTTT', '1.1.1.1'))
  assert.deepEqual(await client.resolve('nope', '1.1.1.1'), { error: 401 })
  const { seq } = await client.say(link, 'hi', [])
  assert.equal(seq, 1)
  const w = await client.wait(link, 0, 10, new AbortController().signal)
  assert.equal(w, null)
  const agent = stubAgentFacade(world)
  assert.equal((await agent.resolve('k'.repeat(64)))?.id, link.id)
  await agent.say(link, '回复')
  assert.equal((await client.wait(link, 1, 10, new AbortController().signal))?.messages[0].text, '回复')
  const admin = stubAdminFacade(world)
  assert.equal((await admin.listLinks()).length, 1)
  let n = 0; const off = admin.subscribe(() => { n++ })
  await admin.adminSay(link.id, 'x'); off(); await admin.adminSay(link.id, 'y')
  assert.equal(n, 1)
})
