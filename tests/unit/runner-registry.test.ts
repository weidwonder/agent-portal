import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRunnerRegistry } from '../../src/runner/registry.js'
import { createClaudeRunner } from '../../src/runner/claude.js'
import { nodeExec, type Exec } from '../../src/runner/dwc.js'
import { FakeRunner } from '../../src/runner/fake.js'
import { FakeClock } from '../helpers/fakeClock.js'
import { RunnerRefused } from '../../src/types/runner.js'
import { sampleSpec } from '../helpers/runnerContract.js'

const dwc = { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats: ['seatA'] }
const noExec: Exec = async () => { throw new Error('不应被调用') }

test('AC-036 claude 运行器配置禁用时无法选择；启用后能力声明为非硬限定', () => {
  const off = createRunnerRegistry({ default: 'dwc', dwc, claude: { enabled: false, command: 'claude' } }, { exec: noExec })
  assert.deepEqual(off.kinds(), ['dwc'])
  assert.throws(() => off.get('claude'), /claude/)
  assert.throws(() => off.get('fake'), /fake/)
  const on = createRunnerRegistry({ default: 'dwc', dwc, claude: { enabled: true, command: 'claude' } }, { exec: noExec, fake: new FakeRunner(new FakeClock()) })
  assert.deepEqual(on.kinds(), ['dwc', 'claude', 'fake'])
  assert.equal(on.get('claude').capabilities.hardConfine, false)
})

test('claude 运行器：非自测链接 fail-closed；自测链接按 -p / --resume 逐回合调用', async () => {
  const calls: string[][] = []
  const exec: Exec = async (argv, o) => {
    calls.push(argv); assert.equal(o?.cwd, '/nonexistent/ws/repo')
    return { stdout: JSON.stringify({ result: '回复' + calls.length, session_id: 'sid-1' }), stderr: '', exitCode: 0 }
  }
  const r = createClaudeRunner({ enabled: true, command: 'claude' }, exec)
  await assert.rejects(r.start(sampleSpec()), (e) => e instanceof RunnerRefused && e.code === 'confine_unavailable')
  const spec = { ...sampleSpec(), unconfined: true, allow_inbound: [] }
  const ref = await r.start(spec); await r.settled()
  assert.deepEqual(await r.poll(ref), { state: 'idle', round: 1, reply: '回复1' })
  await r.send(ref, '继续'); await r.settled()
  assert.equal((await r.poll(ref)).round, 2)
  assert.ok(!calls[0].includes('--resume'))
  assert.deepEqual(calls[1].slice(calls[1].indexOf('--resume')), ['--resume', 'sid-1'])
  assert.deepEqual(calls[1].slice(0, 3), ['claude', '-p', '继续'])
  await r.stop(ref)
  assert.equal((await r.poll(ref)).state, 'gone')
})

test('nodeExec：参数数组不经 shell，非零退出码正常返回，起不了进程才抛错', async () => {
  const ok = await nodeExec(['node', '-e', 'process.stdout.write(process.argv[1]); process.exit(3)', '$(echo hi);ls'])
  assert.deepEqual(ok, { stdout: '$(echo hi);ls', stderr: '', exitCode: 3 })
  await assert.rejects(nodeExec(['/nonexistent/binary-xyz']), /ENOENT/)
})
