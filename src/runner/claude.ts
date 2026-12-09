import type { PortalConfig } from '../types/config.js'
import { type Runner, type RunnerCapabilities, type RunnerRef, type RunnerStartSpec, RunnerRefused, type TurnSnapshot } from '../types/runner.js'
import type { Exec } from './dwc.js'

interface Session { spec: RunnerStartSpec; sessionId?: string; state: TurnSnapshot['state']; round: number; reply: string | null; detail?: string; running: Promise<void> }

/**
 * 直接 claude 运行器（映射草案，本机配置禁用）：每回合 `claude -p <文本> [--resume <session_id>] --append-system-prompt-file <守则> --add-dir <可写根>`，
 * 工作目录为 cwd。沙箱强度取决于官方设置，capabilities.hardConfine=false，因此 fail-closed 下只有自测链接可用，也没有入站放行能力。
 * 会话状态只在内存里，进程重启即丢（poll 返回 gone）。启用前 MUST 对照当时官方文档核对旗标，并补 --settings 注入的权限与沙箱设置。
 */
class ClaudeRunner implements Runner {
  readonly kind = 'claude' as const
  readonly capabilities: RunnerCapabilities = { hardConfine: false, resume: true, inbound: false }
  private readonly sessions = new Map<string, Session>()
  private counter = 0

  constructor(private readonly cfg: PortalConfig['runner']['claude'], private readonly exec: Exec) {}

  async start(spec: RunnerStartSpec): Promise<RunnerRef> {
    if (!this.cfg.enabled) throw new RunnerRefused('confine_unavailable', 'claude 运行器已在配置中禁用')
    if (!spec.unconfined) throw new RunnerRefused('confine_unavailable', '直接 claude 运行器没有硬限定，只能用于自测链接')
    if (spec.allow_inbound.length > 0) throw new RunnerRefused('inbound_unavailable', '直接 claude 运行器不支持入站放行')
    const name = 'claude-' + ++this.counter
    const s: Session = { spec, state: 'idle', round: 0, reply: null, running: Promise.resolve() }
    this.sessions.set(name, s)
    this.turn(s, spec.task_text)
    return { kind: 'claude', name }
  }

  async send(ref: RunnerRef, text: string): Promise<void> {
    const s = this.sessions.get(ref.name)
    if (!s || s.state === 'gone') throw new Error('claude runner: 会话不存在：' + ref.name)
    if (s.state === 'running') throw new Error('claude runner: 回合进行中不能 send')
    this.turn(s, text)
  }

  async poll(ref: RunnerRef): Promise<TurnSnapshot> {
    const s = this.sessions.get(ref.name)
    if (!s) return { state: 'gone', round: 0, reply: null }
    return { state: s.state, round: s.round, reply: s.reply, ...(s.detail ? { detail: s.detail } : {}) }
  }

  async stop(ref: RunnerRef): Promise<void> {
    const s = this.sessions.get(ref.name)
    if (s) s.state = 'gone'
  }

  private turn(s: Session, text: string): void {
    const argv = [this.cfg.command, '-p', text, '--output-format', 'json', '--append-system-prompt-file', s.spec.guard_file]
    for (const d of s.spec.confine_rw) argv.push('--add-dir', d)
    if (s.spec.model) argv.push('--model', s.spec.model)
    if (s.sessionId) argv.push('--resume', s.sessionId)
    s.state = 'running'
    s.running = (async () => {
      try {
        const r = await this.exec(argv, { cwd: s.spec.cwd, timeoutMs: 60 * 60_000 })
        const o = JSON.parse(r.stdout) as { result?: string; session_id?: string; is_error?: boolean }
        if (r.exitCode !== 0 || o.is_error) throw new Error(String(o.result ?? r.stderr ?? 'claude 失败').slice(0, 300))
        if (o.session_id) s.sessionId = o.session_id
        if (s.state === 'running') { s.round++; s.reply = o.result ?? ''; s.state = 'idle' }
      } catch (e) {
        if (s.state === 'running') { s.state = 'failed'; s.detail = (e as Error).message }
      }
    })()
  }

  /** 测试用：等进行中的回合结束。 */
  async settled(): Promise<void> { await Promise.all([...this.sessions.values()].map((x) => x.running)) }
}

export function createClaudeRunner(cfg: PortalConfig['runner']['claude'], exec: Exec): Runner & { settled(): Promise<void> } {
  return new ClaudeRunner(cfg, exec)
}
