import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createTurnEngine, type TurnDeps } from '../../src/engine/turns.js'
import { createAlerter } from '../../src/engine/lifecycle.js'
import { createUsageGuard } from '../../src/engine/usage.js'
import { FakeRunner } from '../../src/runner/fake.js'
import { createStores, type Stores } from '../../src/store/index.js'
import type { AskRecord } from '../../src/types/ask.js'
import type { PortalEvent } from '../../src/types/events.js'
import type { LinkId, LinkRecord } from '../../src/types/link.js'
import type { QueueItem } from '../../src/types/message.js'
import type { Runner, RunnerStartSpec } from '../../src/types/runner.js'
import type { ScenarioManifest } from '../../src/types/scenario.js'
import { createIds } from '../../src/util/ids.js'
import { FakeClock } from '../helpers/fakeClock.js'
import { sampleLink } from '../helpers/sampleLink.js'
import { makeTmp, type Tmp } from '../helpers/tmpData.js'

export interface World {
  tmp: Tmp; clock: FakeClock; stores: Stores; runner: FakeRunner
  events: PortalEvent[]
  startCalls: number; sendCalls: number
  seatResult: { value: string | null }
  /** 出站脱敏替身：测试替换 fn 即可模拟命中。 */
  scanner: { fn: (text: string) => string }
  engine: ReturnType<typeof createTurnEngine>
  rebuild(): ReturnType<typeof createTurnEngine>
  addLink(over?: Partial<LinkRecord>): Promise<LinkRecord>
  enqueue(id: LinkId, text: string, over?: Partial<QueueItem>): Promise<QueueItem>
  /** 假时钟按秒推进，每秒调一次 tick（定时器也会触发，二者幂等）。 */
  drive(id: LinkId, seconds: number): Promise<void>
  link(id: LinkId): Promise<LinkRecord>
  cleanup(): Promise<void>
}

const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => { setImmediate(r) }) }
let counter = 0

export async function makeWorld(opts: { maxActive?: number | null; turnMinutes?: number; scenarioTurnMinutes?: number } = {}): Promise<World> {
  const tmp = await makeTmp('turns')
  const clock = new FakeClock()
  const stores = createStores(tmp.dir, clock)
  const runner = new FakeRunner(clock)
  const events: PortalEvent[] = []
  const ids = createIds()
  const w = { startCalls: 0, sendCalls: 0, seatResult: { value: 'seatA' as string | null }, scanner: { fn: (t: string): string => t } }
  const counting: Runner = {
    get kind() { return runner.kind }, get capabilities() { return runner.capabilities },
    start: (s) => { w.startCalls++; return runner.start(s) },
    send: (r, t) => { w.sendCalls++; return runner.send(r, t) },
    poll: (r) => runner.poll(r), stop: (r) => runner.stop(r),
  }
  const emit = (e: PortalEvent): void => { events.push(e) }
  const alert = createAlerter({ stores, emit })
  const usage = createUsageGuard({
    stores, clock, alert, config: { limits: { inbox_files: 200 } },
    createSystemAsk: async (link, action): Promise<AskRecord> => {
      const rec: AskRecord = {
        id: ids.generic('ask'), ts: clock.now().toISOString(), status: 'pending', origin: 'system', system_action: action,
        reason: '用量超限', verb: '处理', matter: '用量', background: '', tried: [], questions: [], hold_text: '',
      }
      await stores.asks.add(link.id, rec)
      return rec
    },
  })
  const manifest = { name: 'demo', title: 'Demo' } as ScenarioManifest
  const deps: TurnDeps = {
    stores, clock, ids, alert, emit, usage,
    config: { limits: { max_active_turns: opts.maxActive ?? null, turn_minutes: opts.turnMinutes ?? 30 } },
    ...(opts.scenarioTurnMinutes === undefined ? {} : { turnMinutes: () => opts.scenarioTurnMinutes as number }),
    runnerFor: () => counting,
    selectSeat: async () => w.seatResult.value,
    taskContext: async (link) => ({ manifest, texts: { preamble: 'PREAMBLE ' + link.envelope_tag, instruction: 'INSTRUCTION' } }),
    buildSpec: async (link, a): Promise<RunnerStartSpec> => ({
      link_id: link.id, task_text: a.task_text, task_file: a.task_file,
      cwd: join(link.workspace!.root, 'repo'), confine_rw: [link.workspace!.root], confine_ro: [],
      guard_file: '/nonexistent/guard.md', global_file: '/nonexistent/global.md', allow_inbound: [], seat: a.seat,
    }),
    scanReply: async (_link, text) => w.scanner.fn(text),
    forbiddenHits: () => [],
  }
  const world: World = {
    tmp, clock, stores, runner, events, seatResult: w.seatResult, scanner: w.scanner,
    get startCalls() { return w.startCalls }, get sendCalls() { return w.sendCalls },
    engine: createTurnEngine(deps),
    rebuild() { world.engine.dispose(); world.engine = createTurnEngine(deps); return world.engine },
    async addLink(over = {}) {
      const id = over.id ?? 'lk_' + String(++counter).padStart(8, '0')
      const root = join(tmp.dir, 'workspaces', id)
      await mkdir(join(root, 'repo'), { recursive: true })
      await writeFile(join(root, 'repo', '.keep'), '')
      const link = sampleLink({
        id, token: 'tok' + id, agent_key: 'key' + id, workspace: { root, repo: join(root, 'repo'), inbox: join(root, 'inbox'), preview: join(root, 'preview') },
        created_at: clock.now().toISOString(), expires_at: new Date(clock.now().getTime() + 7 * 86400_000).toISOString(),
        ...over,
      })
      return stores.links.create(link)
    },
    async enqueue(id, text, over = {}) {
      const item: QueueItem = {
        id: ids.generic('q'), ts: clock.now().toISOString(), kind: 'chat', text, file_ids: [], deliver_reply: true, status: 'pending', ...over,
      }
      const m = await stores.messages.append(id, { role: 'client', kind: 'chat', text, file_ids: [], client_visible: true, takeover: false })
      item.msg_seq = m.seq
      await stores.queue.add(id, item)
      return item
    },
    async drive(id, seconds) {
      for (let i = 0; i < seconds; i++) {
        await clock.advance(1000); await settle()
        await world.engine.tick(id); await settle()
      }
    },
    link: async (id) => (await stores.links.get(id))!,
    cleanup: async () => { world.engine.dispose(); await world.engine.whenIdle(); await tmp.cleanup() },
  }
  return world
}
