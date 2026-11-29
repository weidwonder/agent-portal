import type { AskEngine } from '../engine/asks.js'
import type { ExternalEvents } from '../engine/external.js'
import type { IpGuard } from '../engine/ipguard.js'
import type { Alerter } from '../engine/lifecycle.js'
import type { TakeoverEngine } from '../engine/takeover.js'
import type { createTurnEngine } from '../engine/turns.js'
import type { UsageGuard } from '../engine/usage.js'
import type { CoreTexts } from '../guard/texts.js'
import type { RunnerRegistry } from '../runner/registry.js'
import type { Stores } from '../store/index.js'
import type { PortalConfig } from '../types/config.js'
import type { PortalEvent } from '../types/events.js'
import type { LinkRecord } from '../types/link.js'
import type { ScenarioManifest } from '../types/scenario.js'
import type { HostActions } from './actions.js'
import type { HostedServices } from './hosted.js'
import type { WorkspaceManager } from '../workspace/manager.js'
import type { Clock } from '../util/clock.js'
import type { Ids } from '../util/ids.js'

/** 端口池（防火墙放行）自检状态：未装时禁止建链接。 */
export interface PortPoolState { ready: boolean; missing: string[] }

/** 三个门面共享的装配结果；门面文件只经它取依赖，不互相引用。 */
export interface Core {
  cfg(): PortalConfig
  stores: Stores
  clock: Clock
  ids: Ids
  repoRoot: string
  /** 代理命令里的 node 绝对路径。 */
  nodePath: string
  coreTexts: CoreTexts
  scenarios(): Map<string, ScenarioManifest>
  scenarioDir(name: string): string
  /** 读场景目录下的 instruction.md 或 client.md 原文（未渲染）。 */
  scenarioText(name: string, file: 'instruction.md' | 'client.md'): Promise<string>
  workspace: WorkspaceManager
  runners(): RunnerRegistry
  asks: AskEngine
  takeover: TakeoverEngine
  external: ExternalEvents
  turns: ReturnType<typeof createTurnEngine>
  usage: UsageGuard
  ipguard: IpGuard
  alert: Alerter
  emit(e: PortalEvent): void
  subscribe(fn: (e: PortalEvent) => void): () => void
  adminName(): Promise<string>
  /** 接管期间管理员有动作：刷新「最近一次管理员动作」，接管兜底重新计时。 */
  noteAdminActivity(id: string): Promise<void>
  /** 对方可见文字的出站脱敏：机密命中返回固定文字并告警，路径遮蔽后放行。 */
  scanText(link: LinkRecord, text: string): Promise<string>
  portPool(): PortPoolState
  refreshPortPool(): Promise<PortPoolState>
  /** 场景声明的托管服务（预览等）；由门户起停。 */
  hosted: HostedServices
  /** 场景声明的宿主动作执行器。 */
  actions: HostActions
  /** 场景出站违禁词：返回 text 命中的词或片段；场景没有声明规则返回空数组；检查出错按命中处理（fail-closed）。 */
  forbiddenHits(link: LinkRecord, text: string): string[]
  /** 停掉链接的会话；没有会话或已停返回 true，失败告警并返回 false。 */
  stopSession(link: LinkRecord, opts?: { quiet?: boolean }): Promise<boolean>
}
