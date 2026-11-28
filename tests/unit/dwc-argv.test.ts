import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDwcRunner } from '../../src/runner/dwc.js'
import { RunnerRefused, type RunnerStartSpec } from '../../src/types/runner.js'
import { DwcStub, fixture } from '../helpers/dwcStub.js'
import { sampleSpec } from '../helpers/runnerContract.js'
import { makeTmp } from '../helpers/tmpData.js'

const cfg = { command: ['dwc', 'sub'], quota_command: ['dwc', 'quota'], seats: ['seatA'] }
const make = (command = cfg.command) => {
  const stub = new DwcStub(command.length)
  return { stub, runner: createDwcRunner({ ...cfg, command }, stub.exec) }
}
const spec = (over: Partial<RunnerStartSpec> = {}): RunnerStartSpec => ({
  ...sampleSpec(), task_file: '/ws/.portal/task.md',
  cwd: '/ws/repo', confine_rw: ['/ws'], confine_ro: ['/skills', '/scn/tools', '/agent-cli'],
  guard_file: '/guard/guard.md', global_file: '/guard/global.md',
  allow_inbound: ['7310@192.168.0.0/16', '7310@10.0.0.0/8'], seat: 'seatA', model: 'sonnet', effort: 'high', ...over,
})

test('AC-028 start 的 argv：座位、模型、限定、守则、全局说明、每个网段一条放行；参数数组、不经 shell', async () => {
  const { stub, runner } = make()
  await runner.start(spec({ task_text: '含 "引号" $(rm) 和空格的任务' }))
  const argv = stub.callsOf('run').find((c) => !c.includes('--help'))!
  assert.deepEqual(argv, ['dwc', 'sub', 'run', '--task-file', '/ws/.portal/task.md', '--seat', 'seatA', '--model', 'sonnet', '--effort', 'high',
    '--cwd', '/ws/repo', '--confine-rw', '/ws', '--confine-ro', '/skills', '--confine-ro', '/scn/tools', '--confine-ro', '/agent-cli',
    '--append-system-prompt-file', '/guard/guard.md', '--global-instructions', '/guard/global.md',
    '--allow-inbound', '7310@192.168.0.0/16', '--allow-inbound', '7310@10.0.0.0/8'])
  assert.ok(!argv.some((a) => a.includes('rm')), '任务全文不进 argv，只经 --task-file')
})

test('start：没给 model / effort 就不传这两个旗标', async () => {
  const { stub, runner } = make()
  await runner.start(spec({ model: undefined, effort: undefined }))
  const argv = stub.callsOf('run').find((c) => !c.includes('--help'))!
  assert.ok(!argv.includes('--model') && !argv.includes('--effort'))
})

test('AC-036 命令前缀改为 dwc-sub 后命令行相应变化', async () => {
  const { stub, runner } = make(['dwc-sub'])
  const ref = await runner.start(spec())
  assert.deepEqual(stub.calls[0], ['dwc-sub', 'run', '--help'])
  assert.deepEqual(stub.calls[1].slice(0, 2), ['dwc-sub', 'run'])
  await runner.poll(ref); await runner.stop(ref)
  assert.deepEqual(stub.calls.slice(-2), [['dwc-sub', 'result', ref.name], ['dwc-sub', 'stop', ref.name]])
})

test('AC-028 续聊 send 不带任何限定参数', async () => {
  const { stub, runner } = make()
  const ref = await runner.start(spec()); stub.finishTurn()
  await runner.send(ref, '继续 --confine-rw /etc')
  assert.deepEqual(stub.callsOf('send')[0], ['dwc', 'sub', 'send', ref.name, '继续 --confine-rw /etc'])
})

test('能力探测：run --help 含全部限定旗标与 --allow-inbound 才为真；只探测一次并缓存', async () => {
  const { stub, runner } = make()
  assert.deepEqual(runner.capabilities, { hardConfine: false, resume: true, inbound: false })
  await runner.start(spec()); await runner.start(spec())
  assert.deepEqual(runner.capabilities, { hardConfine: true, resume: true, inbound: true })
  assert.equal(stub.calls.filter((c) => c.includes('--help')).length, 1)
})

test('AC-029 缺任一限定旗标：confine_unavailable；缺 --allow-inbound：inbound_unavailable；都不会调 run', async () => {
  for (const [drop, code] of [['--confine-ro', 'confine_unavailable'], ['--global-instructions', 'confine_unavailable'], ['--cwd', 'confine_unavailable'],
    ['--append-system-prompt-file', 'confine_unavailable'], ['--allow-inbound', 'inbound_unavailable']] as const) {
    const { stub, runner } = make()
    stub.helpText = fixture('run-help.txt').split(drop).join('--removed')
    await assert.rejects(runner.start(spec()), (e) => e instanceof RunnerRefused && e.code === code, drop)
    assert.equal(stub.callsOf('run').filter((c) => !c.includes('--help')).length, 0)
  }
})

test('AC-029 当前座位内 dwc-sub 的 run --help（无限定参数）一律拒绝', async () => {
  const { stub, runner } = make()
  stub.helpText = fixture('run-help-legacy.txt')
  await assert.rejects(runner.start(spec()), (e) => e instanceof RunnerRefused && e.code === 'confine_unavailable')
  assert.equal(runner.capabilities.hardConfine, false)
})

test('探测命令本身失败按 false 处理且不缓存：恢复后下一次 start 重新探测', async () => {
  const { stub } = make()
  const real = stub.exec; let broken = true
  const flaky = createDwcRunner(cfg, async (argv, o) => { if (broken && argv.includes('--help')) throw new Error('spawn ENOENT'); return real(argv, o) })
  await assert.rejects(flaky.start(spec()), (e) => e instanceof RunnerRefused)
  broken = false
  await flaky.start(spec())
})

test('AC-029 unconfined（仅自测）：不传 --confine-* 也不要求限定能力，仍传守则与全局说明', async () => {
  const { stub, runner } = make()
  stub.helpText = fixture('run-help-legacy.txt')
  await runner.start(spec({ unconfined: true, allow_inbound: [] }))
  const argv = stub.callsOf('run').find((c) => !c.includes('--help'))!
  assert.ok(!argv.includes('--confine-rw') && !argv.includes('--confine-ro') && !argv.includes('--allow-inbound'))
  assert.ok(argv.includes('--append-system-prompt-file') && argv.includes('--global-instructions'))
})

test('AC-029 守则或全局说明位于可写根内：guard_unavailable，不调 run', async () => {
  for (const over of [{ guard_file: '/ws/guard.md' }, { global_file: '/ws/sub/global.md' }]) {
    const { stub, runner } = make()
    await assert.rejects(runner.start(spec(over)), (e) => e instanceof RunnerRefused && e.code === 'guard_unavailable')
    assert.equal(stub.callsOf('run').filter((c) => !c.includes('--help')).length, 0)
  }
  const { runner } = make() // 名字相近但不在根内（/ws2 不是 /ws 的子路径）
  await runner.start(spec({ guard_file: '/ws2/guard.md' }))
})

test('AC-029 run 输出 confined 或 guarded 不为真：立即 stop 并抛 output_unverified', async () => {
  for (const o of [{ confined: false }, { guarded: false }, { confined: undefined }]) {
    const { stub, runner } = make()
    stub.runOverride = o
    await assert.rejects(runner.start(spec()), (e) => e instanceof RunnerRefused && e.code === 'output_unverified')
    assert.equal(stub.callsOf('stop').length, 1)
    assert.equal(stub.callsOf('stop')[0][3], 'dwc-sub-stub-1')
  }
})

test('AC-029 dwc 以「放行未装入」拒绝派发：抛 inbound_unavailable', async () => {
  const { stub, runner } = make()
  stub.failRun = { stdout: '{"ok":false,"error":"inbound_not_installed","detail":"放行未装入防火墙"}\n', stderr: '', exitCode: 5 }
  await assert.rejects(runner.start(spec()), (e) => e instanceof RunnerRefused && e.code === 'inbound_unavailable')
})

test('run 其它失败：抛普通错误并带上输出，核心按起会话失败重试', async () => {
  const { stub, runner } = make()
  stub.failRun = { stdout: '用法：dwc-sub <run|list|…>', stderr: '', exitCode: 64 }
  await assert.rejects(runner.start(spec()), (e) => !(e instanceof RunnerRefused) && /用法/.test((e as Error).message))
})

test('poll：运行中沿用已知轮次，不让 round 回退', async () => {
  const { stub, runner } = make()
  const ref = await runner.start(spec()); stub.finishTurn()
  assert.equal((await runner.poll(ref)).round, 1)
  await runner.send(ref, '再来')
  const s = await runner.poll(ref)
  assert.equal(s.state, 'running'); assert.equal(s.round, 1)
})

test('poll：会话名未知（unknown_name）为 gone；stop 对已不存在的会话幂等', async () => {
  const { runner } = make()
  const ghost = { kind: 'dwc' as const, name: 'dwc-sub-ghost-1' }
  assert.equal((await runner.poll(ghost)).state, 'gone')
  await runner.stop(ghost)
})

test('stop 其它失败：抛错，由核心重试并告警', async () => {
  const stub = new DwcStub()
  const r = createDwcRunner(cfg, async (argv, o) => argv[2] === 'stop' ? { stdout: '{"ok":false,"error":"busy"}', stderr: '', exitCode: 1 } : stub.exec(argv, o))
  const ref = await r.start(spec())
  await assert.rejects(r.stop(ref), /busy/)
})

test('真实 dwc stop 输出纯文字「已收割 <名>（stopped）」且退出码 0：按停止成功处理（端测发现）', async () => {
  const stub = new DwcStub()
  const r = createDwcRunner(cfg, async (argv, o) => argv[2] === 'stop' ? { stdout: '已收割 dwc-sub-2nd-157（stopped）\n', stderr: '', exitCode: 0 } : stub.exec(argv, o))
  await r.stop({ kind: 'dwc', name: 'dwc-sub-2nd-157' })
  const bad = createDwcRunner(cfg, async (argv, o) => argv[2] === 'stop' ? { stdout: '出错了', stderr: 'boom', exitCode: 2 } : stub.exec(argv, o))
  await assert.rejects(bad.stop({ kind: 'dwc', name: 'x' }), /dwc stop 失败/)
})

test('send 失败：抛错', async () => {
  const stub = new DwcStub()
  const r = createDwcRunner(cfg, async (argv, o) => argv[2] === 'send' ? { stdout: '{"ok":false,"error":"busy"}', stderr: '', exitCode: 1 } : stub.exec(argv, o))
  const ref = await r.start(spec()); stub.finishTurn()
  await assert.rejects(r.send(ref, 'x'), /busy/)
})

test('send 超过 128 KB：全文写入工作区 inbox 文件，只发「详见 <路径>」', async () => {
  const tmp = await makeTmp('dwc-big'); const ws = tmp.dir
  try {
    const { stub, runner } = make()
    const ref = await runner.start(spec({ confine_rw: [ws], cwd: join(ws, 'repo') })); stub.finishTurn()
    const big = '长'.repeat(50_000) // 150000 字节 > 128 KB
    await runner.send(ref, big)
    const sent = stub.callsOf('send')[0][4]
    const m = /^详见 (.+)$/.exec(sent)
    assert.ok(m, sent)
    assert.ok(m![1].startsWith(join(ws, 'inbox') + '/'))
    assert.equal(await readFile(m![1], 'utf8'), big)
    // 恰好 128 KB 仍原样直送
    const edge = 'a'.repeat(128 * 1024)
    stub.finishTurn(); await runner.send(ref, edge)
    assert.equal(stub.callsOf('send')[1][4], edge)
  } finally { await tmp.cleanup() }
})

test('send 超长且会话不是本进程起的（无收件目录记录）：抛错而不是截断', async () => {
  const { stub, runner } = make()
  stub.sessions.set('dwc-sub-old-1', { state: 'done', round: 1, reply: 'x' })
  await assert.rejects(runner.send({ kind: 'dwc', name: 'dwc-sub-old-1' }, 'x'.repeat(200_000)), /inbox/)
})
