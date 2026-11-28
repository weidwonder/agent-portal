import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { dirname, join, relative, resolve, isAbsolute } from 'node:path'
import type { PortalConfig } from '../types/config.js'
import { type Runner, type RunnerCapabilities, type RunnerRef, type RunnerStartSpec, RunnerRefused, type TurnSnapshot } from '../types/runner.js'
import { createNewFileInside } from '../util/safewrite.js'
import { parseAck, parseResult, parseRunOutput } from './dwc-parse.js'

export interface ExecOptions { cwd?: string; timeoutMs?: number }
/** 命令行执行结果：非零退出码也正常返回，只有起不了进程才抛错。 */
export interface ExecResult { stdout: string; stderr: string; exitCode: number }
/** argv 数组执行，MUST NOT 经 shell。 */
export type Exec = (argv: string[], opts?: ExecOptions) => Promise<ExecResult>

export const nodeExec: Exec = (argv, opts = {}) => new Promise((done, fail) => {
  execFile(argv[0], argv.slice(1), { cwd: opts.cwd, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 64 * 1024 * 1024, shell: false, encoding: 'utf8' }, (err, stdout, stderr) => {
    if (err && typeof (err as NodeJS.ErrnoException).code !== 'number') return fail(err)
    done({ stdout, stderr, exitCode: err ? ((err as NodeJS.ErrnoException).code as unknown as number) : 0 })
  })
})

const CONFINE_FLAGS = ['--cwd', '--confine-rw', '--confine-ro', '--append-system-prompt-file', '--global-instructions']
const INBOUND_FLAG = '--allow-inbound'
const MAX_SEND_BYTES = 128 * 1024
const INBOUND_NOT_INSTALLED = /inbound_not_installed|放行未装入/

/** p 是否位于 root 之内（含 root 本身）；按解析后的路径段比较，/ws2 不在 /ws 内。 */
function inside(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(p))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

class DwcRunner implements Runner {
  readonly kind = 'dwc' as const
  private caps: RunnerCapabilities = { hardConfine: false, resume: true, inbound: false }
  private probed = false
  private readonly rounds = new Map<string, number>()

  constructor(private readonly cfg: PortalConfig['runner']['dwc'], private readonly exec: Exec) {}

  /** 探测到的能力；首次 start 之前（尚未探测）一律为 false。 */
  get capabilities(): RunnerCapabilities { return this.caps }

  /** 由 `run --help` 是否含全部限定旗标与 --allow-inbound 得出能力。探测命令失败按 false 处理且不缓存，下次 start 重探。 */
  private async probe(): Promise<RunnerCapabilities> {
    if (this.probed) return this.caps
    let help: string
    try {
      const r = await this.exec([...this.cfg.command, 'run', '--help'], { timeoutMs: 30_000 })
      if (r.exitCode !== 0) return this.caps
      help = r.stdout + r.stderr
    } catch { return this.caps }
    this.caps = { hardConfine: CONFINE_FLAGS.every((f) => help.includes(f)), resume: true, inbound: help.includes(INBOUND_FLAG) }
    this.probed = true
    return this.caps
  }

  async start(spec: RunnerStartSpec): Promise<RunnerRef> {
    const caps = await this.probe()
    if (!spec.unconfined && !caps.hardConfine) throw new RunnerRefused('confine_unavailable', 'dwc run 缺少限定参数')
    if (spec.allow_inbound.length > 0 && !caps.inbound) throw new RunnerRefused('inbound_unavailable', 'dwc run 缺少 --allow-inbound')
    for (const f of [spec.guard_file, spec.global_file]) {
      if (spec.confine_rw.some((root) => inside(root, f))) throw new RunnerRefused('guard_unavailable', '守则或全局说明位于可写根内：' + f)
    }
    const argv = [...this.cfg.command, 'run', '--task-file', spec.task_file, '--seat', spec.seat]
    if (spec.model) argv.push('--model', spec.model)
    if (spec.effort) argv.push('--effort', spec.effort)
    argv.push('--cwd', spec.cwd)
    if (!spec.unconfined) {
      for (const d of spec.confine_rw) argv.push('--confine-rw', d)
      for (const d of spec.confine_ro) argv.push('--confine-ro', d)
    }
    argv.push('--append-system-prompt-file', spec.guard_file, '--global-instructions', spec.global_file)
    for (const a of spec.allow_inbound) argv.push(INBOUND_FLAG, a)

    const r = await this.exec(argv, { timeoutMs: 120_000 })
    const text = r.stdout + (r.stderr ? '\n' + r.stderr : '')
    if (INBOUND_NOT_INSTALLED.test(text)) throw new RunnerRefused('inbound_unavailable', '放行未装入防火墙')
    if (r.exitCode !== 0) throw new Error('dwc run 失败（退出码 ' + r.exitCode + '）：' + text.trim().slice(0, 300))
    const out = parseRunOutput(r.stdout)
    if ((!spec.unconfined && out.confined !== true) || out.guarded !== true) {
      await this.exec([...this.cfg.command, 'stop', out.name], { timeoutMs: 30_000 }).catch(() => undefined)
      throw new RunnerRefused('output_unverified', 'dwc run 输出 confined/guarded 不为真')
    }
    const root = spec.confine_rw[0]
    return { kind: 'dwc', name: out.name, ...(out.log ? { log_path: out.log } : {}), ...(root ? { inbox_dir: join(root, 'inbox') } : {}) }
  }

  async send(ref: RunnerRef, text: string): Promise<void> {
    let body = text
    if (Buffer.byteLength(text) > MAX_SEND_BYTES) {
      if (!ref.inbox_dir) throw new Error('消息超过 128 KB 且无工作区 inbox 目录记录：' + ref.name)
      const file = await createNewFileInside(ref.inbox_dir, dirname(ref.inbox_dir), () => 'portal-msg-' + randomBytes(6).toString('hex') + '.md', (fh) => fh.writeFile(text))
      body = '详见 ' + file
    }
    const r = await this.exec([...this.cfg.command, 'send', ref.name, body], { timeoutMs: 60_000 })
    const ack = parseAck(r.stdout)
    if (!ack.ok) throw new Error('dwc send 失败：' + ack.error + (ack.detail ? ' ' + ack.detail : ''))
    if (r.exitCode !== 0) throw new Error('dwc send 退出码 ' + r.exitCode)
  }

  /** round 对外不回退：在跑时 result 不带轮次，沿用本进程见过的最大值。 */
  async poll(ref: RunnerRef): Promise<TurnSnapshot> {
    const r = await this.exec([...this.cfg.command, 'result', ref.name], { timeoutMs: 60_000 })
    const snap = parseResult(r.stdout.trim() ? r.stdout : r.stderr)
    const round = Math.max(this.rounds.get(ref.name) ?? 0, snap.round)
    this.rounds.set(ref.name, round)
    return { ...snap, round }
  }

  /** 会话已不在登记里算停止成功（幂等）；其它失败抛错，由核心重试并告警。 */
  async stop(ref: RunnerRef): Promise<void> {
    const r = await this.exec([...this.cfg.command, 'stop', ref.name], { timeoutMs: 60_000 })
    // dwc stop 成功时只打一行纯文字（「已收割 <名>（<状态>）」），不是 JSON：不可解析但退出码 0 即成功
    const ack = parseAck(r.stdout)
    if (!ack.ok && ack.error === 'unparseable' && r.exitCode === 0) return
    if (!ack.ok && ack.error !== 'unknown_name') throw new Error('dwc stop 失败：' + ack.error + (ack.detail ? ' ' + ack.detail : ''))
  }
}

export function createDwcRunner(cfg: PortalConfig['runner']['dwc'], exec: Exec): Runner {
  return new DwcRunner(cfg, exec)
}
