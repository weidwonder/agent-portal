import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Runner, RunnerStartSpec } from '../../src/types/runner.js'

export function sampleSpec(): RunnerStartSpec {
  return {
    link_id: 'lk_00000001', task_text: '任务书', task_file: '/nonexistent/task.md',
    cwd: '/nonexistent/ws/repo', confine_rw: ['/nonexistent/ws'], confine_ro: ['/nonexistent/skills'],
    guard_file: '/nonexistent/guard.md', global_file: '/nonexistent/global.md',
    allow_inbound: ['7310@192.168.0.0/16'], seat: 'seatA',
  }
}

/** 运行器的被测实例与回合推进钩子。 */
export interface ContractDriver {
  runner: Runner
  /** 让下一回合以 text 为回复结束（FakeRunner 是脚本；dwc 替身是夹具输出）。 */
  scriptReply(text: string): void
  /** 让进行中的回合跑完。 */
  finishTurn(): Promise<void>
}

/**
 * 运行器契约测试：假运行器与 dwc 运行器 MUST 通过同一组（test-spec §3）。
 * start 返回会话名；回合进行中 poll 为 running；结束后 round 加一且 reply 为最后一轮全文；
 * send 在空闲时启动新回合；stop 后 poll 为 gone。
 */
export function runnerContract(name: string, make: () => ContractDriver): void {
  test(name + ' 契约：start 返回会话名，回合进行中 poll 为 running', async () => {
    const d = make(); d.scriptReply('第一轮')
    const ref = await d.runner.start(sampleSpec())
    assert.ok(ref.name.length > 0); assert.equal(ref.kind, d.runner.kind)
    const s = await d.runner.poll(ref)
    assert.equal(s.state, 'running'); assert.equal(s.round, 0); assert.equal(s.reply, null)
  })
  test(name + ' 契约：回合结束后 round 加一且 reply 为最后一轮全文', async () => {
    const d = make(); d.scriptReply('第一轮')
    const ref = await d.runner.start(sampleSpec()); await d.finishTurn()
    const s = await d.runner.poll(ref)
    assert.equal(s.state, 'idle'); assert.equal(s.round, 1); assert.equal(s.reply, '第一轮')
  })
  test(name + ' 契约：send 在空闲时启动新回合，round 单调不减', async () => {
    const d = make(); d.scriptReply('一')
    const ref = await d.runner.start(sampleSpec()); await d.finishTurn()
    d.scriptReply('二')
    await d.runner.send(ref, '继续')
    assert.equal((await d.runner.poll(ref)).state, 'running')
    await d.finishTurn()
    const s = await d.runner.poll(ref)
    assert.equal(s.round, 2); assert.equal(s.reply, '二')
  })
  test(name + ' 契约：stop 后 poll 为 gone', async () => {
    const d = make(); d.scriptReply('一')
    const ref = await d.runner.start(sampleSpec()); await d.finishTurn()
    await d.runner.stop(ref)
    assert.equal((await d.runner.poll(ref)).state, 'gone')
  })
}
