import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Exec, ExecOptions, ExecResult } from '../../src/runner/dwc.js'

const FIXTURES = join(import.meta.dirname, '../fixtures/dwc')
export const fixture = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8')
const fixtureJson = (name: string): Record<string, unknown> => JSON.parse(fixture(name))

type State = 'running' | 'done' | 'stopped' | 'failed'
interface Sess { state: State; round: number; reply: string | null; seat?: string }

/**
 * dwc 命令行替身：按 `<前缀> run|send|result|stop` 与额度命令 `dwc quota`（不带前缀，按 argv[1] 认）的输出形态（tests/fixtures/dwc）应答，
 * 不起任何进程。calls 按顺序记录每次收到的 argv，供断言命令行。
 */
export class DwcStub {
  readonly calls: string[][] = []
  readonly sessions = new Map<string, Sess>()
  helpText = fixture('run-help.txt')
  /** 非空时下一次 run 以该输出与退出码失败（只一次）。 */
  failRun: ExecResult | null = null
  /** 覆盖 run 成功输出里的字段（如 confined: false）。 */
  runOverride: Record<string, unknown> = {}
  quotaOutput = fixture('quota.json')
  /** 额度用尽的席位：在其上起的会话立即失败，续聊（send 回 ok）后同样立即失败；result 报 failed、error_summary 为 5 小时额度用尽。 */
  readonly exhaustedSeats = new Set<string>()
  private nextReply = '(stub) ok'
  private counter = 0

  constructor(private readonly prefixLen = 2) {}

  scriptReply(text: string): void { this.nextReply = text }
  /** 让所有在跑的回合结束。 */
  finishTurn(): void {
    for (const s of this.sessions.values()) if (s.state === 'running') { s.state = 'done'; s.round++; s.reply = this.nextReply }
  }
  /** 让所有在跑的回合失败（result 报 failed）；之后 send 可续聊。 */
  failRunning(): void {
    for (const s of this.sessions.values()) if (s.state === 'running') s.state = 'failed'
  }
  /** quota 按 `dwc quota` 认（额度命令不带 sub 前缀），其余动词按 `<前缀> <动词>` 认。 */
  callsOf(verb: string): string[][] { return this.calls.filter((c) => c[this.prefixLen] === verb || (verb === 'quota' && c[1] === 'quota')) }

  readonly exec: Exec = async (argv: string[], _opts?: ExecOptions): Promise<ExecResult> => {
    this.calls.push(argv)
    const verb = argv[this.prefixLen]
    const out = (o: unknown, exitCode = 0): ExecResult => ({ stdout: typeof o === 'string' ? o : JSON.stringify(o) + '\n', stderr: '', exitCode })
    if (verb === 'quota' || argv[1] === 'quota') return out(this.quotaOutput)
    if (verb === 'run') {
      if (argv.includes('--help')) return out(this.helpText)
      if (this.failRun) { const f = this.failRun; this.failRun = null; return f }
      const name = 'dwc-sub-stub-' + ++this.counter
      const seat = argv.includes('--seat') ? argv[argv.indexOf('--seat') + 1] : undefined
      this.sessions.set(name, { state: seat !== undefined && this.exhaustedSeats.has(seat) ? 'failed' : 'running', round: 0, reply: null, seat })
      return out({ ...fixtureJson('run-ok.json'), name, ...this.runOverride })
    }
    const name = argv[this.prefixLen + 1]
    const s = this.sessions.get(name)
    if (!s) return out(fixtureJson('error-unknown-name.json'), 64)
    if (verb === 'send') {
      s.state = s.seat !== undefined && this.exhaustedSeats.has(s.seat) ? 'failed' : 'running'
      return out({ ...fixtureJson('send-ok.json'), name })
    }
    if (verb === 'stop') { s.state = 'stopped'; return out({ ...fixtureJson('stop-ok.json'), name }) }
    if (verb === 'result') {
      if (s.state === 'running') return out({ ...fixtureJson('result-running.json'), name })
      if (s.state === 'failed') return out({ ...fixtureJson('result-failed-5h-limit.json'), name, seat: s.seat, round: s.round })
      const base = fixtureJson(s.state === 'stopped' ? 'result-stopped.json' : 'result-done.json')
      return out({ ...base, name, round: s.round, result: s.state === 'stopped' ? '' : s.reply })
    }
    return { stdout: '用法：dwc-sub …', stderr: '', exitCode: 64 }
  }
}
