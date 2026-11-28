import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeRunner } from '../../src/runner/fake.js'
import { RunnerRefused } from '../../src/types/runner.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { FakeClock } from '../helpers/fakeClock.js'
import { makeTmp } from '../helpers/tmpData.js'
import { runnerContract, sampleSpec } from '../helpers/runnerContract.js'
import { createDwcRunner } from '../../src/runner/dwc.js'
import { DwcStub } from '../helpers/dwcStub.js'

// 同一组契约；S5 的 dwc 运行器用命令行替身接入同一函数。
runnerContract('FakeRunner', () => {
  const clock = new FakeClock()
  const runner = new FakeRunner(clock)
  return {
    runner,
    scriptReply: (text) => { runner.reply(text, { afterMs: 5000 }) },
    finishTurn: async () => { await clock.advance(5000); await runner.settled() },
  }
})

// dwc 运行器经命令行替身接入同一组契约。
runnerContract('DwcRunner', () => {
  const stub = new DwcStub()
  const runner = createDwcRunner({ command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats: ['seatA'] }, stub.exec)
  return { runner, scriptReply: (text) => stub.scriptReply(text), finishTurn: async () => { stub.finishTurn() } }
})

test('FakeRunner：未到 afterMs 之前回合仍在跑，到点才结束', async () => {
  const clock = new FakeClock(); const r = new FakeRunner(clock)
  r.reply('好的', { afterMs: 20_000 })
  const ref = await r.start(sampleSpec())
  await clock.advance(19_999)
  assert.equal((await r.poll(ref)).state, 'running')
  await clock.advance(1); await r.settled()
  const s = await r.poll(ref)
  assert.equal(s.state, 'idle'); assert.equal(s.round, 1); assert.equal(s.reply, '好的')
})

test('FakeRunner：按脚本顺序先执行 writeFile / runCommands，再回复', async () => {
  const clock = new FakeClock(); const r = new FakeRunner(clock)
  const order: string[] = []
  r.writeFile('out/a.txt', 'hi')
  r.runCommands([async () => { order.push('c1') }, async () => { order.push('c2') }])
  r.reply('done')
  const spec = sampleSpec()
  const tmp = await makeTmp('fr'); const dir = tmp.dir
  try {
    spec.confine_rw = [dir]; spec.cwd = dir
    const ref = await r.start(spec); await r.settled()
    assert.deepEqual(order, ['c1', 'c2'])
    assert.equal(await readFile(join(dir, 'out/a.txt'), 'utf8'), 'hi')
    assert.equal((await r.poll(ref)).reply, 'done')
  } finally { await tmp.cleanup() }
})

test('FakeRunner：dropNextSend 让下一次 send 静默丢失，再下一次正常', async () => {
  const clock = new FakeClock(); const r = new FakeRunner(clock)
  const ref = await r.start(sampleSpec()); await r.settled()
  r.dropNextSend(); r.reply('二')
  await r.send(ref, '第一条')
  assert.equal((await r.poll(ref)).state, 'idle'); assert.equal((await r.poll(ref)).round, 1)
  await r.send(ref, '第二条'); await r.settled()
  assert.equal((await r.poll(ref)).round, 2)
  assert.deepEqual(r.received.map((x) => [x.kind, x.text, x.dropped]), [
    ['start', sampleSpec().task_text, false], ['send', '第一条', true], ['send', '第二条', false]])
})

test('FakeRunner：failStart(n) 前 n 次起会话失败，之后成功', async () => {
  const r = new FakeRunner(new FakeClock())
  r.failStart(2)
  await assert.rejects(r.start(sampleSpec()), /start failed/)
  await assert.rejects(r.start(sampleSpec()), /start failed/)
  assert.equal((await r.start(sampleSpec())).kind, 'fake')
})

test('FakeRunner：refuse(code) 抛 RunnerRefused，只一次', async () => {
  const r = new FakeRunner(new FakeClock())
  r.refuse('guard_unavailable')
  await assert.rejects(r.start(sampleSpec()), (e) => e instanceof RunnerRefused && e.code === 'guard_unavailable')
  await r.start(sampleSpec())
})

test('FakeRunner：refuseInbound 下一次 start 抛 inbound_unavailable', async () => {
  const r = new FakeRunner(new FakeClock())
  r.refuseInbound()
  await assert.rejects(r.start(sampleSpec()), (e) => e instanceof RunnerRefused && e.code === 'inbound_unavailable')
  await r.start(sampleSpec())
})

test('FakeRunner：能力声明决定是否 fail-closed', async () => {
  const r = new FakeRunner(new FakeClock())
  r.capabilities = { hardConfine: false, resume: true, inbound: true }
  await assert.rejects(r.start(sampleSpec()), (e) => e instanceof RunnerRefused && e.code === 'confine_unavailable')
  await r.start({ ...sampleSpec(), unconfined: true })
  r.capabilities = { hardConfine: true, resume: true, inbound: false }
  await assert.rejects(r.start(sampleSpec()), (e) => e instanceof RunnerRefused && e.code === 'inbound_unavailable')
})

test('FakeRunner：crash 后 poll 为 gone', async () => {
  const r = new FakeRunner(new FakeClock())
  const ref = await r.start(sampleSpec()); await r.settled()
  r.crash()
  assert.equal((await r.poll(ref)).state, 'gone')
})

test('FakeRunner：回合进行中 send 属于核心违约，抛错', async () => {
  const clock = new FakeClock(); const r = new FakeRunner(clock)
  r.reply('x', { afterMs: 1000 })
  const ref = await r.start(sampleSpec())
  await assert.rejects(r.send(ref, '插队'), /running/)
})
