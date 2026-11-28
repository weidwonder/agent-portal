import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, stat, readdir } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { join } from 'node:path'
import { createStores } from '../../src/store/index.js'
import { makeTmp } from '../helpers/tmpData.js'
import { FakeClock } from '../helpers/fakeClock.js'
import { sampleLink } from '../helpers/sampleLink.js'

async function open() {
  const tmp = await makeTmp('store'); const clock = new FakeClock()
  return { tmp, clock, st: createStores(tmp.dir, clock) }
}

test('links：创建、按令牌与密钥查找、更新递增 version', async () => {
  const { tmp, st } = await open()
  try {
    const l = sampleLink({ id: 'lk_00000001', token: 'AAAAAAAAAAAAAAAA', agent_key: 'k'.repeat(64) })
    await st.links.create(l)
    assert.equal((await st.links.get(l.id))?.version, 1)
    assert.equal((await st.links.findByToken('AAAAAAAAAAAAAAAA'))?.id, l.id)
    assert.equal((await st.links.findByToken('BBBBBBBBBBBBBBBB')), null)
    assert.equal((await st.links.findByKey('k'.repeat(64)))?.id, l.id)
    const u = await st.links.update(l.id, (x) => { x.label = '新名字' })
    assert.equal(u.version, 2); assert.equal(u.label, '新名字')
    assert.equal((await st.links.list()).length, 1)
    assert.equal(await st.links.get('lk_ffffffff'), null)
    await assert.rejects(st.links.create(l), /exists/)
  } finally { await tmp.cleanup() }
})

test('links：令牌比对大小写敏感', async () => {
  const { tmp, st } = await open()
  try {
    await st.links.create(sampleLink({ id: 'lk_00000002', token: 'AbCdEfGhIjKlMnOp' }))
    assert.equal(await st.links.findByToken('abcdefghijklmnop'), null)
  } finally { await tmp.cleanup() }
})

test('messages：seq 每链接从 1 起、永不复用，重启后接着编', async () => {
  const { tmp, clock, st } = await open()
  try {
    const a = await st.messages.append('lk_00000001', { role: 'client', kind: 'chat', text: 'hi', file_ids: [], client_visible: true, takeover: false })
    const b = await st.messages.append('lk_00000001', { role: 'agent', kind: 'chat', text: 'yo', file_ids: [], client_visible: true, takeover: false })
    const o = await st.messages.append('lk_00000002', { role: 'client', kind: 'chat', text: 'x', file_ids: [], client_visible: true, takeover: false })
    assert.deepEqual([a.seq, b.seq, o.seq], [1, 2, 1])
    assert.equal(a.ts, clock.now().toISOString())
    const st2 = createStores(tmp.dir, clock)
    assert.equal((await st2.messages.append('lk_00000001', { role: 'system', kind: 'event', text: 's', file_ids: [], client_visible: false, takeover: false })).seq, 3)
    assert.deepEqual((await st2.messages.after('lk_00000001', 1, 10)).map((m) => m.seq), [2, 3])
    assert.deepEqual((await st2.messages.after('lk_00000001', 0, 2)).map((m) => m.seq), [1, 2])
    assert.equal(await st2.messages.lastSeq('lk_00000001'), 3)
    assert.equal(await st2.messages.lastSeq('lk_0000ffff'), 0)
  } finally { await tmp.cleanup() }
})

test('queue / asks / turn / artifacts / usage：默认值与读写往返', async () => {
  const { tmp, st } = await open()
  try {
    const id = 'lk_00000001'
    assert.deepEqual(await st.queue.read(id), [])
    await st.queue.add(id, { id: 'q1', ts: 't', kind: 'chat', text: 'a', file_ids: [], deliver_reply: true, status: 'pending' })
    await st.queue.update(id, 'q1', (q) => { q.status = 'sent'; q.batch_id = 'b1' })
    assert.equal((await st.queue.read(id))[0].status, 'sent')
    assert.equal((await st.turn.get(id)).phase, 'idle')
    const t = await st.turn.get(id); t.phase = 'running'; await st.turn.save(id, t)
    assert.equal((await st.turn.get(id)).phase, 'running')
    assert.deepEqual(await st.asks.list(id), [])
    assert.deepEqual(await st.artifacts.list(id), [])
    assert.equal((await st.usage.get(id)).turns, 0)
    await assert.rejects(st.queue.update(id, 'nope', () => {}), /not found/)
  } finally { await tmp.cleanup() }
})

test('files：登记、删除追加 deleted 记录、本体只读 0444 且删除时清除', async () => {
  const { tmp, clock, st } = await open()
  try {
    const id = 'lk_00000001'
    const w = await st.files.writeBodyStream(id, 'f_00000001', 'a/b.txt', Readable.from([Buffer.from('hello')]), 1024)
    assert.equal(w.bytes, 5)
    assert.equal(w.sha256, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824')
    assert.equal((await stat(w.path)).mode & 0o777, 0o444)
    assert.match(w.path, /f_00000001-ab\.txt$/)
    const rec = await st.files.add(id, { id: 'f_00000001', name: 'ab.txt', bytes: 5, sha256: w.sha256, direction: 'client_to_agent' })
    assert.equal(rec.ts, clock.now().toISOString())
    assert.equal((await st.files.get(id, 'f_00000001'))?.deleted_at, undefined)
    await st.files.remove(id, 'f_00000001')
    assert.ok((await st.files.get(id, 'f_00000001'))?.deleted_at)
    await assert.rejects(stat(w.path))
    const raw = (await readFile(join(tmp.dir, 'links', id, 'files.jsonl'), 'utf8')).trim().split('\n')
    assert.equal(raw.length, 2)
    assert.equal((await st.files.list(id)).length, 1)
  } finally { await tmp.cleanup() }
})

test('files：超过上限抛 TooLargeError 并清掉临时文件', async () => {
  const { tmp, st } = await open()
  try {
    await assert.rejects(st.files.writeBodyStream('lk_00000001', 'f_00000002', 'x.bin', Readable.from([Buffer.alloc(2048)]), 1024), { name: 'TooLargeError' })
    const dir = join(tmp.dir, 'links', 'lk_00000001', 'files')
    assert.deepEqual(await readdir(dir).catch(() => []), [])
  } finally { await tmp.cleanup() }
})

test('events：单链接事件与全局 events.log', async () => {
  const { tmp, st } = await open()
  try {
    await st.events.append('lk_00000001', { kind: 'state', text: 'a' })
    assert.equal((await st.events.read('lk_00000001'))[0].text, 'a')
    await st.events.log({ type: 'help', link_id: 'lk_00000001', label: '产品经理甲', text: '数据库连不上' })
    await st.events.log({ type: 'config_reload_failed', text: '第一行\n第二行 | 含竖线' })
    const lines = (await readFile(join(tmp.dir, 'events.log'), 'utf8')).trim().split('\n')
    assert.equal(lines.length, 2, '每个事件单行')
    const f1 = lines[0].split(' | ')
    assert.equal(f1.length, 5); assert.match(f1[0], /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/)
    assert.deepEqual(f1.slice(1), ['help', 'lk_00000001', '产品经理甲', '数据库连不上'])
    const f2 = lines[1].split(' | ')
    assert.deepEqual(f2.slice(1), ['config_reload_failed', '-', '-', '第一行 第二行 ｜ 含竖线'], '无链接写 -，换行折空格，竖线换全角')
  } finally { await tmp.cleanup() }
})

test('requests：超过 1 MiB 后保留最新一半', async () => {
  const { tmp, st } = await open()
  try {
    const id = 'lk_00000001'
    const pad = 'x'.repeat(10_000)
    for (let i = 0; i < 130; i++) await st.requests.append(id, { ip: '1.1.1.1', path: '/', headers: { pad }, n: i })
    const all = await st.requests.readAll(id)
    const size = (await stat(join(tmp.dir, 'links', id, 'requests.jsonl'))).size
    assert.ok(size <= 1024 * 1024, 'size ' + size)
    assert.equal(all[all.length - 1].n, 129)
    assert.ok(all.length >= 40 && all.length < 130)
  } finally { await tmp.cleanup() }
})

test('settings：默认空，更新合并后落盘', async () => {
  const { tmp, st } = await open()
  try {
    assert.deepEqual(await st.settings.get(), {})
    assert.deepEqual(await st.settings.update({ admin_name: '老王' }), { admin_name: '老王' })
    assert.deepEqual(await createStores(tmp.dir, new FakeClock()).settings.get(), { admin_name: '老王' })
  } finally { await tmp.cleanup() }
})
