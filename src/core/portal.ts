import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { writeAdminPasswordHash } from '../config/adminPassword.js'
import { createLoginGuard, type LoginGuard } from '../http/admin/login.js'
import { type AdminDeps } from '../http/admin/routes.js'
import { systemOpener } from '../http/admin/files.js'
import { createAskEngine, raiseAlert, type EngineDeps } from '../engine/asks.js'
import { createExternalEvents } from '../engine/external.js'
import { createIpGuard } from '../engine/ipguard.js'
import { createAlerter, recoverActiveLinks } from '../engine/lifecycle.js'
import { startEscalationTimer } from '../engine/escalation.js'
import { scanOutbound, secretKinds } from '../engine/outbound.js'
import { createTakeoverEngine, noteAdminActivity } from '../engine/takeover.js'
import { createTurnEngine } from '../engine/turns.js'
import { adminBaseUrl, createSystemNotifier } from '../engine/sysnotify.js'
import { createUsageGuard } from '../engine/usage.js'
import { checkFirewall } from '../guard/firewall.js'
import { withLink } from '../util/mutex.js'
import { A, ensureGuardFiles, loadCoreTexts, verifyGuardFiles, withPublicPreview, type CoreTexts } from '../guard/texts.js'
import { createRunnerRegistry, type RunnerRegistry } from '../runner/registry.js'
import { nodeExec, type Exec } from '../runner/dwc.js'
import { parseQuota, type SeatQuota } from '../runner/dwc-parse.js'
import { selectSeat } from '../runner/seats.js'
import { renderTemplate } from '../scenario/render.js'
import { loadScenarios } from '../scenario/registry.js'
import { createStores } from '../store/index.js'
import type { AdminFacade, AgentFacade, ClientFacade } from '../types/api.js'
import type { PortalConfig } from '../types/config.js'
import type { PortalEvent } from '../types/events.js'
import type { LinkRecord } from '../types/link.js'
import { RunnerRefused, type Runner, type RunnerRef } from '../types/runner.js'
import type { ScenarioManifest } from '../types/scenario.js'
import { systemClock, type Clock } from '../util/clock.js'
import { createIds, type Ids } from '../util/ids.js'
import { createPortAllocator } from '../workspace/ports.js'
import { createWorkspaceManager } from '../workspace/manager.js'
import { sweepMergeTmp } from '../workspace/mergeback.js'
import { reloadConfig } from '../config/load.js'
import { createAdminFacade } from './admin.js'
import { createAgentFacade } from './agent.js'
import { createHostedServices, type HostedOptions } from './hosted.js'
import { createHostActions } from './actions.js'
import { forbiddenHits as matchForbidden, forbiddenRulesOf } from '../engine/forbidden.js'
import { renderActionList } from '../tasks/actionsText.js'
import { createClientFacade } from './client.js'
import type { Core, PortPoolState } from './context.js'
import { endLink, lifecyclePass, previewProbePass } from './lifecycle.js'
import { templateVars } from './vars.js'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export interface PortalOptions {
  config: PortalConfig
  /** 配置文件路径；给了才能 reload。 */
  configPath?: string
  repoRoot?: string
  clock?: Clock
  ids?: Ids
  /** 执行 dwc 与 claude 命令；测试换成替身。 */
  exec?: Exec
  /** 弹 macOS 系统通知用的命令执行器；缺省真实执行。与 exec 分开，免得 dwc 替身收到 osascript。 */
  notifyExec?: Exec
  /** 判断 terminal-notifier 路径是否可执行；缺省查文件系统，测试换成替身免得依赖本机有没有装。 */
  notifierExists?: (path: string) => Promise<boolean>
  /** 缺省取 process.platform；只有 darwin 才弹系统通知。 */
  platform?: string
  /** 假运行器（测试与装配）；给了就能选 runner=fake。 */
  fakeRunner?: Runner
  coreTextDir?: string
  scenariosDir?: string
  webRoot?: string
  nodePath?: string
  /** 托管服务的退避与超时参数；测试注入更短的值。 */
  hosted?: HostedOptions
}

export interface Portal {
  core: Core
  client: ClientFacade
  agent: AgentFacade
  admin: AdminFacade
  login: LoginGuard
  /** 管理接口的装配依赖（日志、访问记录、通知测试、恢复暂停、能力开关）。 */
  adminDeps(over?: Partial<AdminDeps>): AdminDeps
  webRoot: string
  /** 守则文件就绪、端口池自检、恢复在跑的链接、启动兜底定时器。 */
  start(): Promise<void>
  /** SIGHUP：重读配置与场景；失败保留上一份并告警。 */
  reload(): Promise<{ ok: boolean; errors?: string[]; ignored?: string[] }>
  stop(): Promise<void>
}

/** 装配核心：把存储、引擎、运行器与三个门面接在一起。 */
export async function createPortal(opts: PortalOptions): Promise<Portal> {
  let config = opts.config
  const cfg = (): PortalConfig => config
  const repoRoot = opts.repoRoot ?? REPO_ROOT
  const clock = opts.clock ?? systemClock
  const ids = opts.ids ?? createIds()
  const exec = opts.exec ?? nodeExec
  const coreTextDir = opts.coreTextDir ?? join(repoRoot, 'core-text')
  const scenariosDir = opts.scenariosDir ?? join(repoRoot, 'scenarios')
  const webRoot = opts.webRoot ?? join(repoRoot, 'web')
  const stores = createStores(config.data_dir, clock)

  const listeners = new Set<(e: PortalEvent) => void>()
  const emit = (e: PortalEvent): void => { for (const fn of [...listeners]) { try { fn(e) } catch { /* 订阅者出错不影响主流程 */ } } }
  const subscribe = (fn: (e: PortalEvent) => void): (() => void) => { listeners.add(fn); return () => { listeners.delete(fn) } }
  const alert = createAlerter({ stores, emit })

  // 宿主（macOS）系统通知：新求助与所有告警（含求助超时升级）都经 emit 总线，这里统一订阅，失败只写 events.log。
  // 点击打开（terminal-notifier 才有）：新求助与求助超时到求助收件箱，其他带链接的告警到该链接详情，其余到管理台首页；
  // 同一链接的求助（含超时）、同一链接的其他告警、同一类无链接告警各自替换旧通知。
  const sysNotify = createSystemNotifier({
    enabled: () => cfg().notify.system,
    notifierPath: () => cfg().notify.notifier_path,
    adminUrl: () => adminBaseUrl(cfg().listen.admin),
    platform: opts.platform ?? process.platform,
    exec: opts.notifyExec ?? nodeExec,
    ...(opts.notifierExists ? { isExecutable: opts.notifierExists } : {}),
    logFailure: (text) => stores.events.log({ type: 'system_notify_failed', text }),
  })
  async function announce(e: PortalEvent): Promise<void> {
    if (e.type === 'help_new') {
      const link = await stores.links.get(e.link_id)
      const ask = (await stores.asks.list(e.link_id)).find((a) => a.id === e.ask_id)
      await sysNotify.notify({ title: '代理有事等你回答', body: (link ? link.label + '：' : '') + (ask?.reason ?? '有一条新的求助'), group: 'help', linkId: e.link_id, inbox: true })
    } else if (e.type === 'alert') {
      const label = e.link_id ? (await stores.links.get(e.link_id))?.label : undefined
      await sysNotify.notify({ title: e.code === 'ask_unanswered' ? '求助超时无人答复' : e.code === 'scenario_notice' ? '代理提醒' : '需要你处理', body: (label ? label + '：' : '') + e.text, group: e.code === 'ask_unanswered' ? 'help' : e.link_id ? 'link' : 'alert.' + e.code, linkId: e.link_id, inbox: e.code === 'ask_unanswered' })
    }
  }
  subscribe((e) => { void announce(e).catch(() => { /* 系统通知是附加提醒，出错不影响主流程 */ }) })

  const coreTexts: CoreTexts = await loadCoreTexts(coreTextDir)
  let scenarios = await loadScenarios(scenariosDir)
  const ports = createPortAllocator(config.data_dir, config.preview_ports)
  const workspace = createWorkspaceManager({ dataDir: config.data_dir, config: cfg, ports, scenario: (n) => scenarios.get(n), scenariosDir })

  let pool: PortPoolState = { ready: false, missing: [] }
  /** 端口池未装的告警只在进入该状态时发一次；自检通过后复位。 */
  let poolAlerted = false
  async function refreshPortPool(): Promise<PortPoolState> {
    // 经门户转发预览时预览端口不对外开放，不需要防火墙放行：端口池视为就绪，不自检、不告警。
    if (cfg().preview_proxy) { pool = { ready: true, missing: [] }; poolAlerted = false; return pool }
    const r = await checkFirewall(cfg())
    pool = { ready: r.ok, missing: r.missing }
    if (r.ok) poolAlerted = false
    else if (!poolAlerted) { poolAlerted = true; await alert('port_pool_missing', undefined, A.firewallSteps(cfg(), r.missing)) }
    return pool
  }

  // 运行器：包一层，派发被 dwc 以「放行未装入」拒绝时置端口池未装状态。
  let inner: RunnerRegistry
  const wrappers = new WeakMap<Runner, Runner>()
  function guardInbound(r: Runner): Runner {
    return {
      kind: r.kind,
      get capabilities() { return r.capabilities },
      start: async (spec) => {
        try { return await r.start(spec) } catch (e) {
          if (e instanceof RunnerRefused && e.code === 'inbound_unavailable') {
            pool = { ready: false, missing: [e.message] }
            poolAlerted = true
            await alert('port_pool_missing', spec.link_id, A.firewallSteps(cfg(), [e.message]))
          }
          throw e
        }
      },
      send: (ref, text) => r.send(ref, text),
      poll: (ref) => r.poll(ref),
      stop: (ref) => r.stop(ref),
    }
  }
  function buildRegistry(): RunnerRegistry {
    inner = createRunnerRegistry(cfg().runner, { exec, ...(opts.fakeRunner ? { fake: opts.fakeRunner } : {}) })
    return {
      kinds: () => inner.kinds(),
      get(kind) {
        const r = inner.get(kind)
        let w = wrappers.get(r)
        if (!w) { w = guardInbound(r); wrappers.set(r, w) }
        return w
      },
    }
  }
  let registry = buildRegistry()

  const adminName = async (): Promise<string> => (await stores.settings.get()).admin_name ?? cfg().admin.display_name

  const deps: EngineDeps = {
    stores, clock, ids, emit, tick: (id) => turns.tick(id), adminName, scanText: (l, t) => scanText(l, t),
    adminDisplayName: (l) => scenarios.get(l.scenario)?.admin_display_name, forbiddenHits,
    get limits() { return cfg().limits },
  }
  const asks = createAskEngine(deps)
  const takeover = createTakeoverEngine(deps, asks)
  const external = createExternalEvents(deps)
  const usage = createUsageGuard({
    stores, clock, alert, get config() { return { limits: cfg().limits } },
    createSystemAsk: (l, a) => asks.createSystem(l, a),
  })
  const ipguard = createIpGuard({
    links: stores.links, clock, alert: (code, link, text) => alert(code, link.id, text),
    expire: async (l) => { await endLink(core, l.id, 'expired') },
  })

  async function scanText(link: LinkRecord, text: string): Promise<string> {
    const c = cfg()
    const tokens = new Set((await stores.links.list()).map((l) => l.token))
    const ctx = {
      allTokens: tokens, adminHash: c.admin.password_hash,
      privatePaths: [c.data_dir, join(c.data_dir, 'workspaces'), ...Object.values(c.projects).map((p) => p.path), ...(link.workspace?.source ? [link.workspace.source] : []), ...(link.workspace?.transfer ? [link.workspace.transfer.root] : []), homedir()],
    }
    const r = scanOutbound(link, text, ctx)
    if (r.blocked) {
      await alert('outbound_blocked', link.id, A.outboundBlocked(link.label, secretKinds(link, text, ctx), Array.from(text).length))
    } else if (r.masked > 0) {
      await stores.events.append(link.id, { kind: 'path_masked', text: '遮蔽了 ' + r.masked + ' 处内部路径' })
    }
    return r.text
  }

  /** 场景出站违禁词；检查出错按命中处理（fail-closed）。 */
  function forbiddenHits(link: LinkRecord, text: string): string[] {
    const rules = forbiddenRulesOf(scenarios.get(link.scenario))
    if (!rules) return []
    try { return matchForbidden(rules, text) } catch { return ['(违禁词检查出错)'] }
  }

  let quotaAlertAt: number | null = null

  async function pickSeat(link: LinkRecord): Promise<string | null> {
    const m = scenarios.get(link.scenario)
    const fixed = m?.runner?.seat
    if (link.runner !== 'dwc') return fixed ?? link.runner
    const c = cfg().runner.dwc
    if (!fixed && c.seats.length === 1) return c.seats[0]
    let quota: SeatQuota[] | null = null
    if (!fixed) {
      try { quota = parseQuota((await exec(c.quota_command)).stdout) } catch { quota = null }
    }
    const pick = selectSeat(fixed, c.seats, quota)
    if (!pick) return null
    if (pick.reason.startsWith('额度读不到')) {
      const now = clock.now().getTime()
      // 读不到额度是全局原因，每条新链接都告警只会刷屏：1 小时内同一原因只发一次。
      if (quotaAlertAt === null || now - quotaAlertAt >= 3_600_000) {
        quotaAlertAt = now
        await alert('quota_unreadable', link.id, A.quotaUnreadable(pick.seat))
      }
    }
    return pick.seat
  }

  const scenarioText = (name: string, file: 'instruction.md' | 'client.md'): Promise<string> => readFile(join(scenariosDir, name, file), 'utf8')

  const turns = createTurnEngine({
    stores, clock, ids, get config() { return { limits: cfg().limits } }, usage, alert, emit,
    turnMinutes: (l) => scenarios.get(l.scenario)?.limits?.turn_minutes ?? cfg().limits.turn_minutes,
    runnerFor: (l) => registry.get(l.runner),
    selectSeat: pickSeat,
    async taskContext(link) {
      const m = scenarios.get(link.scenario)
      if (!m) throw new Error('scenario not found: ' + link.scenario)
      const vars = templateVars(core, link, m)
      const actionList = renderActionList(m, vars.agent_cli)
      const common = renderTemplate(coreTexts.preamble, vars)
      // 经门户转发预览（公网）时才接上公网预览一节；关闭时通用说明逐字不变。
      const preamble = cfg().preview_proxy ? withPublicPreview(common, renderTemplate(coreTexts.publicPreview, vars)) : common
      return { manifest: m, texts: { preamble: actionList ? preamble + '\n\n' + actionList : preamble, instruction: renderTemplate(await scenarioText(m.name, 'instruction.md'), vars) } }
    },
    async buildSpec(link, a) {
      const m = scenarios.get(link.scenario) as ScenarioManifest
      const c = cfg()
      const ws = link.workspace
      if (!ws) throw new Error('link has no workspace: ' + link.id)
      const rw = [ws.root]
      let guard
      try { guard = await verifyGuardFiles(c.data_dir, rw) } catch (e) { throw new RunnerRefused('guard_unavailable', e instanceof Error ? e.message : String(e)) }
      const vars = templateVars(core, link, m)
      // 场景 tools 目录可选；dwc 遇到不存在的限定目录会拒绝起会话
      const toolsDir = join(core.scenarioDir(m.name), 'tools')
      const hasTools = await stat(toolsDir).then((s) => s.isDirectory(), () => false)
      const ro = new Set<string>([c.skills_dir, ...(hasTools ? [toolsDir] : []), join(repoRoot, 'agent-cli')])
      for (const p of m.access?.ro ?? []) ro.add(renderTemplate(p, vars))
      // 往来文件：只把本链接的 transfer 目录给代理读（收到的附件在其中），不扩大到整个 transfer_dir。
      if (ws.transfer) ro.add(ws.transfer.dir)
      const unconfined = link.self_test && c.allow_unconfined
      return {
        link_id: link.id, task_text: a.task_text, task_file: a.task_file,
        cwd: ws.repo ?? ws.root, confine_rw: rw, confine_ro: [...ro], guard_file: guard.guardFile, global_file: guard.globalFile,
        // 自测链接与经门户转发预览时都不对外开放预览端口
        allow_inbound: link.self_test || c.preview_proxy ? [] : c.inbound.cidrs.map((cidr) => link.preview_port + '@' + cidr),
        seat: a.seat, model: m.runner?.model ?? 'opus', ...(m.runner?.effort ? { effort: m.runner.effort } : {}),
        ...(unconfined ? { unconfined: true } : {}),
      }
    },
    scanReply: scanText,
    forbiddenHits,
  })

  const hosted = createHostedServices(() => core, opts.hosted)
  const actions = createHostActions(() => core)
  const core: Core = {
    hosted, actions, forbiddenHits,
    cfg, stores, clock, ids, repoRoot, nodePath: opts.nodePath ?? process.execPath, coreTexts,
    scenarios: () => scenarios, scenarioDir: (n) => join(scenariosDir, n), scenarioText,
    workspace, runners: () => registry, asks, takeover, external, turns, usage, ipguard, alert, emit, subscribe,
    adminName, noteAdminActivity: (id) => noteAdminActivity(deps, id), scanText,
    portPool: () => pool, refreshPortPool,
    async stopSession(link, o) {
      if (!link.agent.session_name) return true
      const ref: RunnerRef = { kind: link.runner, name: link.agent.session_name, ...(link.agent.log_path ? { log_path: link.agent.log_path } : {}) }
      try { await registry.get(link.runner).stop(ref); return true } catch (e) {
        if (!o?.quiet) await alert('stop_failed', link.id, '停止会话失败：' + (e instanceof Error ? e.message : String(e)))
        return false
      }
    },
  }

  const client = createClientFacade(core)
  const agent = createAgentFacade(core)
  const admin = createAdminFacade(core)
  const login = createLoginGuard({ passwordHash: config.admin.password_hash, onFlood: (t) => { void alert('login_flood', undefined, t) } })
  let stopTimer: (() => void) | null = null

  /** 启动自检（eng-spec §2.5）：数据目录可写、dwc 命令能运行；不满足就抛错，由入口打印原因并拒绝启动。 */
  async function preflight(): Promise<void> {
    const c = cfg()
    try {
      await mkdir(c.data_dir, { recursive: true })
      const probe = join(c.data_dir, '.preflight-' + process.pid)
      await writeFile(probe, 'ok')
      await rm(probe, { force: true })
    } catch (e) { throw new Error('数据目录不可写（' + c.data_dir + '）：' + (e instanceof Error ? e.message : String(e))) }
    const dwc = c.runner.dwc
    let r: Awaited<ReturnType<Exec>>
    try { r = await exec([...dwc.command, 'run', '--help'], { timeoutMs: 30_000 }) } catch (e) {
      throw new Error('dwc 命令无法运行（' + dwc.command.join(' ') + '）：' + (e instanceof Error ? e.message : String(e)))
    }
    if (r.exitCode !== 0) throw new Error('dwc 命令 --help 以退出码 ' + r.exitCode + ' 结束（' + dwc.command.join(' ') + '）')
  }

  /** 开启 preview_proxy 时给还没有预览密钥的链接补上（新链接建时即有，只有本字段出现之前建的链接缺）；preview_proxy 只在重启时变化，启动时补一次即可。 */
  async function backfillPreviewKeys(): Promise<void> {
    if (!cfg().preview_proxy) return
    for (const l of await stores.links.list()) {
      if (!l.preview_key) await withLink(l.id, () => stores.links.update(l.id, (x) => { x.preview_key ??= ids.previewKey() }))
    }
  }

  /** 上次运行在准备工作区的过程中中断的链接：转 prepare_failed，管理台才有「重试」可点。 */
  async function failInterruptedPreparations(): Promise<void> {
    for (const l of await stores.links.list()) {
      if (l.status !== 'preparing') continue
      await stores.links.update(l.id, (x) => { x.status = 'prepare_failed'; x.prepare_error = 'interrupted' })
      await alert('prepare_failed', l.id, '工作区准备被重启打断，请在详情页重试：' + l.label)
    }
  }

  return {
    core, client, agent, admin, login, webRoot,
    adminDeps(over = {}) {
      return {
        clock, dataDir: cfg().data_dir, webRoot: join(webRoot, 'admin'), opener: systemOpener,
        notifyTest: () => { emit({ type: 'notify_test' }) },
        systemNotifyTest: () => sysNotify.notify({ title: '测试通知', body: '收到这条说明 macOS 系统通知正常。', group: 'test' }),
        readLog: (id, tail) => admin.logTail(id, tail),
        requests: (id) => stores.requests.readAll(id),
        unpause: async (id) => {
          await asks.restoreUsage(id)
        },
        logEvent: (e) => stores.events.log(e),
        ...(opts.configPath ? {
          persistPasswordHash: async (hash: string) => {
            await writeAdminPasswordHash(opts.configPath as string, hash)
            config.admin.password_hash = hash // 外发扫描与配置重载比对的都是内存里的这份
          },
        } : {}),
        capabilities: () => ({ allow_unconfined: cfg().allow_unconfined, claude_enabled: cfg().runner.claude.enabled, link_limits: cfg().link_limits }),
        ...over,
      }
    },
    async start() {
      await preflight()
      await sweepMergeTmp(cfg().data_dir)
      await ensureGuardFiles(cfg().data_dir, coreTextDir)
      await refreshPortPool()
      await failInterruptedPreparations()
      await backfillPreviewKeys()
      await lifecyclePass(core)
      await recoverActiveLinks({ stores, engine: turns })
      await hosted.recover()
      stopTimer = startEscalationTimer({
        stores, clock, emit, get limits() { return cfg().limits },
        extra: [() => lifecyclePass(core), () => previewProbePass(core)],
      })
    },
    async reload() {
      if (!opts.configPath) return { ok: false, errors: ['没有配置文件路径'] }
      const r = reloadConfig(opts.configPath, config)
      if (r.error) {
        await raiseAlert({ stores, emit }, 'config_reload_failed', undefined, r.error.join('；'))
        return { ok: false, errors: r.error }
      }
      try { scenarios = await loadScenarios(scenariosDir) } catch (e) {
        const errors = e instanceof Error ? [e.message] : [String(e)]
        await raiseAlert({ stores, emit }, 'config_reload_failed', undefined, '场景目录重载失败：' + errors.join('；'))
        return { ok: false, errors }
      }
      config = r.config
      registry = buildRegistry()
      await ensureGuardFiles(config.data_dir, coreTextDir)
      await refreshPortPool()
      return { ok: true, ignored: r.ignored }
    },
    async stop() {
      stopTimer?.(); stopTimer = null
      turns.dispose()
      await turns.whenIdle()
      actions.stopAll()
      await hosted.stopAll()
    },
  }
}
