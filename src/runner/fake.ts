import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import type { RunnerKind } from '../types/link.js'
import { type Runner, type RunnerCapabilities, type RunnerRef, type RunnerRefusedCode, type RunnerStartSpec, RunnerRefused, type TurnSnapshot } from '../types/runner.js'
import type { Clock } from '../util/clock.js'

export interface FakeTurnContext { spec: RunnerStartSpec; ref: RunnerRef; text: string; round: number }
/** runCommands 里的一条命令：测试闭包用真实代理命令或门面调用代理接口，模拟真实代理行为。 */
export type FakeCommand = (ctx: FakeTurnContext) => Promise<void>

type Step =
  | { t: 'write'; path: string; content: string }
  | { t: 'cmds'; cmds: FakeCommand[] }
  | { t: 'reply'; text: string; afterMs: number }

interface Session {
  spec: RunnerStartSpec; ref: RunnerRef
  state: TurnSnapshot['state']; round: number; reply: string | null; detail?: string
  /** 被 stop 停掉（区别于崩溃）：与真实 dwc 一致，之后的 send 在原会话上续聊。 */
  stopped?: boolean
  /** 启动即失败、没有会话 id：之后不能续聊。 */
  neverStarted?: boolean
  /** 拿到会话 id 后随即失败（如席位额度用尽）：续聊 send 成功，但会话又以同一原因失败。 */
  failsWith?: string
  running: Promise<void>
}

export interface FakeReceived { kind: 'start' | 'send'; text: string; spec?: RunnerStartSpec; dropped: boolean }

/**
 * 脚本化假运行器（test-spec §3）。reply / runCommands / writeFile 按调用顺序累积成「下一回合的脚本」，
 * 以 reply 收尾；回合开始时取走一份脚本，没有脚本则回一句默认回复。
 * 时间由注入的 Clock 推进：reply 的 afterMs 从回合开始算起，假时钟 advance 到点才结束回合。
 */
export class FakeRunner implements Runner {
  readonly kind: RunnerKind = 'fake'
  capabilities: RunnerCapabilities = { hardConfine: true, resume: true, inbound: true }
  /** 收到的 start / send 调用，供断言。 */
  readonly received: FakeReceived[] = []

  private sessions = new Map<string, Session>()
  private scripts: Step[][] = []
  private pending: Step[] = []
  private dropNext = false
  private failStarts = 0
  private startFailedSessions = 0
  private failingSessions: { n: number; detail: string } = { n: 0, detail: '' }
  private failStops = 0
  private failPolls = 0
  private refusal: RunnerRefusedCode | null = null
  private counter = 0

  constructor(private readonly clock: Clock) {}

  // ───── 脚本 DSL ─────
  /** 回合结束并给出回复；afterMs 默认 0。到此为止的累积步骤成为一份回合脚本。 */
  reply(text: string, opts: { afterMs?: number } = {}): this {
    this.scripts.push([...this.pending, { t: 'reply', text, afterMs: opts.afterMs ?? 0 }])
    this.pending = []
    return this
  }
  runCommands(cmds: FakeCommand[]): this { this.pending.push({ t: 'cmds', cmds }); return this }
  /** 回合内写文件：相对路径落在 confine_rw[0]（缺省 cwd）下，绝对路径原样。 */
  writeFile(path: string, content: string): this { this.pending.push({ t: 'write', path, content }); return this }
  dropNextSend(): this { this.dropNext = true; return this }
  failStart(n: number): this { this.failStarts = n; return this }
  /** 接下来 n 次 start 返回会话名，但会话启动失败（poll 为 failed/failed_to_start；之后 send 抛错）：与真实 dwc 起会话后未拿到会话 id 一致。 */
  failToStart(n: number): this { this.startFailedSessions = n; return this }
  /** 接下来 n 次 start 起的会话拿到会话 id 后随即失败（poll 为 failed、detail 为给定原因）；之后向它续聊仍以同一原因失败。与 dwc 在额度用尽的席位上起会话一致。 */
  failSessions(n: number, detail: string): this { this.failingSessions = { n, detail }; return this }
  /** 正在跑回合的会话失败（poll 为 failed）；之后可续聊。 */
  failRunning(detail: string): this {
    for (const s of this.sessions.values()) if (s.state === 'running') { s.state = 'failed'; s.detail = detail }
    return this
  }
  /** 接下来 n 次 poll 抛错（会话保持原状）：与 dwc result 命令本身出错一致。 */
  failPoll(n: number): this { this.failPolls = n; return this }
  /** 接下来 n 次 stop 抛错（会话保持原状）。 */
  failStop(n: number): this { this.failStops = n; return this }
  refuse(code: RunnerRefusedCode): this { this.refusal = code; return this }
  refuseInbound(): this { return this.refuse('inbound_unavailable') }
  /** 会话消失：给定会话或全部未结束会话的 poll 返回 gone。 */
  crash(ref?: RunnerRef): this {
    for (const s of this.sessions.values()) if (!ref || s.ref.name === ref.name) s.state = 'gone'
    return this
  }
  /** 等所有进行中的回合脚本跑完；脚本里有 afterMs 的回复要先推进假时钟，否则一直等。 */
  async settled(): Promise<void> {
    for (;;) {
      const live = [...this.sessions.values()].map((s) => s.running)
      await Promise.all(live)
      if ([...this.sessions.values()].every((s, i) => s.running === live[i])) return
    }
  }

  // ───── Runner ─────
  async start(spec: RunnerStartSpec): Promise<RunnerRef> {
    if (this.refusal) { const code = this.refusal; this.refusal = null; throw new RunnerRefused(code) }
    if (this.failStarts > 0) { this.failStarts--; throw new Error('fake runner: start failed') }
    if (!this.capabilities.hardConfine && !spec.unconfined) throw new RunnerRefused('confine_unavailable')
    if (spec.allow_inbound.length > 0 && !this.capabilities.inbound) throw new RunnerRefused('inbound_unavailable')
    const ref: RunnerRef = { kind: 'fake', name: 'fake-' + ++this.counter, log_path: undefined }
    const s: Session = { spec, ref, state: 'idle', round: 0, reply: null, running: Promise.resolve() }
    this.sessions.set(ref.name, s)
    this.received.push({ kind: 'start', text: spec.task_text, spec, dropped: false })
    if (this.startFailedSessions > 0) { this.startFailedSessions--; s.state = 'failed'; s.detail = 'failed_to_start'; s.neverStarted = true; return ref }
    if (this.failingSessions.n > 0) { this.failingSessions.n--; s.failsWith = this.failingSessions.detail; s.state = 'failed'; s.detail = s.failsWith; return ref }
    this.runTurn(s, spec.task_text)
    return ref
  }

  async send(ref: RunnerRef, text: string): Promise<void> {
    const s = this.sessions.get(ref.name)
    if (s?.stopped) { s.stopped = false; s.state = 'idle' }
    if (!s || s.state === 'gone') throw new Error('fake runner: session gone: ' + ref.name)
    if (s.neverStarted) throw new Error('send_undelivered 目标 ' + ref.name + ' 已结束且未捕获会话 id（启动失败态），无法送达')
    if (s.state === 'running') throw new Error('fake runner: send while turn running (核心只应在空闲时发送)')
    const dropped = this.dropNext
    this.dropNext = false
    this.received.push({ kind: 'send', text, dropped })
    if (s.failsWith !== undefined) { s.state = 'failed'; s.detail = s.failsWith; return }
    if (!dropped) this.runTurn(s, text)
  }

  async poll(ref: RunnerRef): Promise<TurnSnapshot> {
    if (this.failPolls > 0) { this.failPolls--; throw new Error('fake runner: poll failed') }
    const s = this.sessions.get(ref.name)
    if (!s) return { state: 'gone', round: 0, reply: null }
    return { state: s.state, round: s.round, reply: s.reply, detail: s.detail }
  }

  async stop(ref: RunnerRef): Promise<void> {
    if (this.failStops > 0) { this.failStops--; throw new Error('fake runner: stop failed') }
    const s = this.sessions.get(ref.name)
    if (s) { s.state = 'gone'; s.stopped = true }
  }

  private runTurn(s: Session, text: string): void {
    const steps = this.scripts.shift() ?? [...this.pending.splice(0), { t: 'reply', text: '(fake) ok', afterMs: 0 } as Step]
    s.state = 'running'
    const replyStep = steps.find((x): x is Extract<Step, { t: 'reply' }> => x.t === 'reply')!
    // 定时器在回合开始时就登记，之后的文件与命令步骤花多久都不影响假时钟的推进。
    const due = replyStep.afterMs > 0 ? new Promise<void>((done) => { this.clock.setTimer(done, replyStep.afterMs) }) : Promise.resolve()
    const ctx: FakeTurnContext = { spec: s.spec, ref: s.ref, text, round: s.round }
    s.running = (async () => {
      try {
        for (const step of steps) {
          if (step.t === 'write') {
            const root = s.spec.confine_rw[0] ?? s.spec.cwd
            const full = isAbsolute(step.path) ? step.path : resolve(root, step.path)
            await mkdir(dirname(full), { recursive: true })
            await writeFile(full, step.content)
          } else if (step.t === 'cmds') {
            for (const c of step.cmds) await c(ctx)
          }
        }
        await due
        if (s.state === 'running') { s.round++; s.reply = replyStep.text; s.state = 'idle' }
      } catch (e) {
        if (s.state === 'running') { s.state = 'failed'; s.detail = (e as Error).message }
      }
    })()
  }
}
