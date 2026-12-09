---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-09'
authority_refs:
  - '实现切片的划分、依赖与合并顺序'
  - '各切片的对外接口签名、测试与验收命令'
---

# agent-portal coding plan（并行实现切片）

> 本文按 RFC 2119 解释关键词。需求与接口细节只在 `docs/spec/2026-11-28-agent-portal-core-eng-spec.md`（下称 eng-spec）与设计定稿（下称设计），本文只写切片边界、对外签名、依赖与验收，不复制 spec 内容。验收项编号见 eng-spec §11，测试方案见 `docs/spec/2026-11-28-agent-portal-core-test-spec.md`。

## 0. 总则

- **一片一个 worktree、一个子代理**：分支 `feat/<切片编号>-<短名>`，目录 `.worktrees/<切片编号>`（项目标记块的 `worktree-dir`）；临时文件只放该 worktree 的 `.tmp/`，不放系统临时目录。合并方式 `direct`（solo）：门禁通过后逐片合入 `main`。
- **文件归属互不重叠**：每片只改自己列出的文件；公共类型、配置、存储原语、测试辅助只由 S0 改。需要改 S0 产物时，向主会话提出，MUST NOT 在本片里顺手改。装配（路由挂载、门面实例化）只在 S12。
- **面向接口并行**：S1–S11 只依赖 S0 的类型与桩（`tests/helpers/stubFacades.ts`、假运行器、假时钟、临时数据目录），不依赖彼此的实现；跨片调用一律经 eng-spec §3.4 的门面或本文各片「对外接口」签名。
- **实现任务书 MUST 写明**：先加载 `dw-workflow`、`dw-prose`、`dw-code-facts`；按 TDD，先写能变红的测试再实现；小步提交（每个可验证的小单元一次提交，不用 `git add -A`）；文字类产物（提示词、固定文字、说明模板）改动要有对应行为验证；不得改动 `docs/spec/`、`docs/decisions/`、`docs/设计要点.md`、原型（差距记 `docs/TODO.md` 并回报）；回报里列出实际跑过的命令与结果，没跑的写「未执行」。
- **验收命令约定**（S0 建立）：`npm run typecheck`（`tsc --noEmit`）；单文件 `npx tsx --test tests/unit/<名>.test.ts`；全量 `npm test`（unit + integration）；端到端 `npm run test:e2e`；真实依赖 `npm run test:real`（缺依赖自动跳过并输出「未执行」清单）。
- **派发节奏**：同时在跑的 Codex 进程不超过 3 个；先派 S0 并验收合入，再按 §2 的波次派发；撞限流不自动重试。需求类与评审门的忠实轴、agent 轴只交 Claude 执行（见全局派发策略）。

## 1. 切片总览

| 切片 | 一句话 | 依赖 | 规模 | 波次 |
|---|---|---|---|---|
| S0 | 骨架与公共类型、配置、存储原语、假运行器、测试辅助 | — | 约 30 个小文件（多为类型与原语，属例外） | 0 |
| S1 | 场景注册与渲染、工作区（克隆、敏感清除、端口、合回） | S0 | 8 | 1 |
| S2 | 回合调度、任务书与信封、状态推导、用量上限 | S0 | 6 | 1 |
| S3 | 求助、接管、外部事件、兜底定时器 | S0 | 6 | 1 |
| S4 | 出站脱敏、IP 锁与限流、守则与全局说明、防火墙自检、核心文本 | S0 | 8 | 1 |
| S5 | dwc 运行器、输出解析、选座、直接 claude 桩 | S0 | 6 | 1 |
| S6 | 客户端接口（监听 A）与链接入口文档 | S0（桩） | 7 | 1 |
| S7 | 代理接口（监听 C）与代理命令 | S0（桩） | 5 | 1 |
| S8 | 管理接口（监听 B）、登录防暴力、SSE | S0（桩） | 7 | 1 |
| S9 | 管理台前端（agent 一览、新建、详情、求助收件箱、通知） | S0（api 类型）；联调依赖 S8 | 8 | 1 |
| S10 | 浏览器对话页 `/chat` | S0（api 类型）；联调依赖 S6 | 3 | 1 |
| S11 | prd 场景与局域网预览工具 | S0；运行依赖 S7 的事件接口契约 | 6 | 1 |
| S12 | 装配、部署、端到端 | S1–S8、S11 已合入 | 7 | 2 |
| S13 | 真实 dwc 联调（含真实预览联调） | S12；dwclaude 合入；管理员一次性安装 | 3（夹具与报告） | 3 |
| S14 | WorkBuddy 实测 | S12、用户安排 | 2（夹具与说明调整） | 3 |

波次 1 内的片互不依赖，可同时进行（受 3 个并发上限，建议顺序 S2、S3、S5 → S1、S4、S6 → S7、S8、S11 → S9、S10）。S12 在波次 1 全部合入后开始。

## 2. 切片

### S0 骨架与公共类型、配置、存储原语、假运行器

- **目标**：建立可编译可测试的仓库骨架；把 eng-spec §2、§3.4 的全部类型落成代码；提供其余切片共用的原语与测试辅助。
- **涉及文件**：`package.json`（`type: module`，dev 依赖 `typescript` `tsx` `@types/node`，运行期零依赖）、`tsconfig.json`、`config.example.json`；`src/types/*.ts`（link message ask runner scenario config api events）；`src/util/*.ts`（atomic jsonl mutex ids clock errors safepath）；`src/store/*.ts`（links messages queue asks files artifacts turn events requests settings usage，每个导出以 `link_id` 为参数的对象）；`src/config/{load,validate}.ts`；`tests/helpers/*.ts`（fakeClock、fakeRunner DSL、tmpData、gitFixture、httpClient、stubFacades）；`tests/fixtures/dwc/` 占位。
- **对外接口**（签名在 eng-spec §2.3、§3.4，S0 原样落地；这里列 S0 独有的）：

```ts
export interface Clock { now(): Date; sleep(ms: number): Promise<void>; setTimer(fn: () => void, ms: number): () => void }
export function withLink<T>(id: LinkId, fn: () => Promise<T>): Promise<T>;            // 每链接一把进程内互斥锁
export function atomicWriteJson(path: string, value: unknown, mode?: number): Promise<void>;   // 同目录临时文件 + fsync + rename
export class JsonlFile<T> { append(v: T): Promise<void>; readAll(): Promise<T[]> }    // 读取容忍最后一行不完整
export function loadConfig(path: string): { config: PortalConfig } | { error: string[] };   // 解析管线见 eng-spec §2.5
export function safeJoin(root: string, rel: string): string | null;                    // 越界返回 null
export class FakeRunner implements Runner { /* 脚本化 DSL 见 test-spec §3：reply、runCommands、dropNextSend、failStart、refuse、refuseInbound、crash、writeFile、capabilities */ }
export function stubClientFacade(): ClientFacade;  // 另有 stubAgentFacade、stubAdminFacade：内存实现，供 S6/S7/S8 测路由
```

- **依赖**：无。
- **测试与验收**：`npm run typecheck` 通过；`npx tsx --test tests/unit/atomic.test.ts tests/unit/jsonl.test.ts tests/unit/mutex.test.ts tests/unit/config.test.ts tests/unit/runner-contract.test.ts` 全绿（原子写崩溃不留半文件、JSONL 末行容错、同链接互斥、配置非法重载保留旧值、假运行器契约）；AC-036（假运行器部分）、AC-037（配置部分）。
- **规模**：约 30 个小文件，以类型与原语为主，是唯一超过 8 个文件的片。

### S1 场景与工作区

- **目标**：场景目录加载与模板渲染；工作区准备、敏感清除、端口分配、合回源仓库。
- **涉及文件**：`src/scenario/{registry,render,options}.ts`、`src/workspace/{manager,gitclone,emptydir,ports,sensitive,mergeback}.ts` 与对应测试。
- **对外接口**：

```ts
export function loadScenarios(dir: string): Promise<Map<string, ScenarioManifest>>;
export function renderTemplate(text: string, vars: Record<string, string>): string;       // 未知变量抛 ValidationError（建链接时报错）
export function validateParams(m: ScenarioManifest, params: Record<string, string>, cfg: PortalConfig): string[];   // 一次返回全部错误
export interface WorkspaceManager {
  prepare(link: LinkRecord, m: ScenarioManifest): Promise<WorkspaceInfo>;                 // §4.7，失败回滚
  cleanup(link: LinkRecord): Promise<void>;
  mergePreview(link: LinkRecord): Promise<MergePreview>;
  mergeBack(link: LinkRecord, digest: string): Promise<{ branch: string }>;
}
export interface PortAllocator { allocate(id: LinkId): number; release(id: LinkId): void }
```

- **依赖**：S0。
- **测试与验收**：`npx tsx --test tests/unit/render.test.ts tests/unit/ports.test.ts tests/unit/sensitive.test.ts tests/integration/workspace.test.ts tests/integration/mergeback.test.ts`；AC-001、AC-002、AC-003、AC-031、AC-032、AC-042（模板部分）、AC-051、AC-025（端口部分）。
- **规模**：约 8 个源文件加测试。

### S2 回合调度与任务书

- **目标**：每链接回合调度（合并、核验重发、恢复、去重交付）、信封与任务书、状态推导、用量上限与暂停。
- **涉及文件**：`src/tasks/compose.ts`、`src/engine/{turns,lifecycle,status,usage}.ts` 与测试。
- **对外接口**：

```ts
export function composeBatch(link: LinkRecord, items: QueueItem[]): { text: string; batch_id: string; deliver_reply: boolean };   // §4.2 信封与防伪改写
export function composeTask(link: LinkRecord, m: ScenarioManifest, firstBatch: string, texts: { preamble: string }): string;
export interface TurnEngine { tick(id: LinkId): Promise<void>; onClientMessage(id: LinkId): Promise<void> }
export function deriveDisplayStatus(link: LinkRecord, asks: AskRecord[], turn: TurnState, now: Date): DisplayStatus; // 当时口径；现行为 deriveChatStatus / deriveAgentStatus（AgentLive 输入），见 eng-spec §4.11
export interface UsageGuard { afterTurn(link: LinkRecord): Promise<void>; checkUpload(link: LinkRecord, bytes: number): Promise<'ok' | 'file_size' | 'exchange_total'> }
```

- **依赖**：S0。求助、外部事件对 `tick` 的调用经 S0 的 `TurnEngine` 接口。
- **测试与验收**：`npx tsx --test tests/unit/compose.test.ts tests/unit/status.test.ts tests/integration/turns.test.ts tests/integration/usage.test.ts`；AC-007（回合去重）、AC-008、AC-009、AC-010、AC-037（并发上限）、AC-038（状态推导）、AC-047、AC-048。
- **规模**：约 6 个源文件加测试。

### S3 求助、接管、外部事件与兜底

- **目标**：求助生命周期（含系统求助与 30 分钟二次提醒）、接管与交还（含 30 分钟提醒）、外部事件入队与合并、兜底定时器。
- **涉及文件**：`src/engine/{asks,takeover,external,escalation}.ts` 与测试。
- **对外接口**：

```ts
export interface AskEngine {
  create(link: LinkRecord, req: AskRequest): Promise<{ ask_id: string; hold_sent: boolean }>;
  await(link: LinkRecord, askId: string, waitMs: number, signal: AbortSignal): Promise<AskPoll>;
  answer(askId: string, answers: AskAnswer[]): Promise<void>;
  createSystem(link: LinkRecord, action: AskRecord['system_action']): Promise<AskRecord>;
  cancelAll(id: LinkId, reason: AskRecord['cancelled_reason']): Promise<void>;
}
export interface TakeoverEngine { takeover(id: LinkId, o: { cancelAsk: boolean }): Promise<void>; releasePreview(id: LinkId): Promise<ReleasePreview>; release(id: LinkId, note?: string): Promise<void> }
export interface ExternalEvents { post(link: LinkRecord, ev: { title: string; text: string; dedupe_key?: string }): Promise<{ queued: boolean; merged: boolean }> }
export function startEscalationTimer(deps: { clock: Clock; /* stores, notifier */ }): () => void;
```

- **依赖**：S0；与 S2 经 `TurnEngine.tick` 与队列存储交互，不直接引用其实现。
- **测试与验收**：`npx tsx --test tests/unit/ask-validate.test.ts tests/integration/asks.test.ts tests/integration/takeover.test.ts tests/integration/external.test.ts tests/integration/escalation.test.ts`；AC-014、AC-015、AC-016、AC-020、AC-021、AC-022、AC-046、AC-049（假时钟）。
- **规模**：约 6 个源文件加测试。

### S4 安全与核心文本

- **目标**：出站脱敏（机密与路径）、IP 锁与限流、守则与全局说明文件的维护、防火墙端口池自检、核心文本模板。
- **涉及文件**：`src/engine/{outbound,ipguard}.ts`、`src/guard/{texts,firewall}.ts`、`core-text/{guard.md,global-instructions.md,preamble.md,client-protocol.md.tpl,client-human.html.tpl}` 与测试。
- **对外接口**：

```ts
export function scanOutbound(link: LinkRecord, text: string, ctx: { allTokens: Set<string>; adminHash: string; privatePaths: string[] }): { text: string; blocked: boolean; masked: number };
export function resolveClient(token: string, ip: string, entry: boolean): Promise<{ link: LinkRecord } | { error: 401 | 403 | 410 | 429 | 503 }>;
export function ensureGuardFiles(dataDir: string, srcDir: string): Promise<{ guardFile: string; globalFile: string }>;   // 原子替换、0444、index.json
export function checkFirewall(cfg: PortalConfig): Promise<{ ok: boolean; missing: string[] }>;                          // 端口池 × 网段是否都在锚点文件里
```

- **依赖**：S0。文本类产物（守则、全局说明、通用说明、客户端说明）的措辞即行为，改动要有行为验证（联调时 S13、S14 执行）。
- **测试与验收**：`npx tsx --test tests/unit/outbound.test.ts tests/unit/guard-files.test.ts tests/unit/firewall.test.ts tests/unit/text-scan.test.ts tests/integration/ipguard.test.ts`；AC-012、AC-027、AC-034、AC-050、AC-054、AC-055、AC-057、AC-058。
- **规模**：约 4 个源文件加 5 个文本文件加测试。

### S5 dwc 运行器与选座

- **目标**：把运行器接口落到 `dwc sub` 命令行；解析 `result` 与 `quota` 固定输出；选座；直接 claude 桩。
- **涉及文件**：`src/runner/{dwc,dwc-parse,seats,claude,registry}.ts`、`tests/helpers/dwcStub.ts`（命令行替身）、`tests/fixtures/dwc/*`（从真实输出固化）。
- **对外接口**：

```ts
export function createDwcRunner(cfg: PortalConfig['runner']['dwc'], exec: Exec): Runner;       // 参数数组调用，不经 shell；§3.5
export function parseResult(raw: string): TurnSnapshot;                                         // 固定字段 JSON
export function parseQuota(raw: string): SeatQuota[];
export function selectSeat(fixed: string | undefined, seats: string[], quota: SeatQuota[] | null): { seat: string; reason: string } | null;   // 设计 §3.3
```

- **依赖**：S0。第一步在座位内固化真实输出到夹具（run/send/result/stop/list 与 `dwc quota`，运行中与已结束两种 result）；dwclaude 合入后补抓限定参数的 run 输出（该补抓归 S13）。
- **测试与验收**：`npx tsx --test tests/unit/runner-contract.test.ts tests/unit/dwc-parse.test.ts tests/unit/seats.test.ts tests/unit/dwc-argv.test.ts`（同一组运行器契约测试对假运行器与 dwc 运行器通过）；AC-028、AC-029（运行器部分）、AC-036、AC-056。
- **规模**：约 6 个源文件加替身与夹具。

### S6 客户端接口

- **目标**：监听 A 的全部路由与链接入口文档（人/AI 判据、Markdown 说明与提示页渲染）。
- **涉及文件**：`src/http/router.ts`（路由表原语）、`src/http/client/{routes,entry,upload,wait}.ts` 与测试。
- **对外接口**：

```ts
export function buildClientRoutes(f: ClientFacade): RouteTable;                    // 路径 /l/<令牌>/…，不含管理与代理路由
export function renderEntry(link: LinkRecord, kind: 'md' | 'html', texts: CoreTexts, cfg: PortalConfig): string;
export function isHuman(req: { accept?: string; secFetchDest?: string; query: Record<string, string> }): boolean;
```

- **依赖**：S0（门面类型与桩）。真实门面由 S12 装配。
- **测试与验收**：`npx tsx --test tests/integration/client-routes.test.ts tests/unit/entry.test.ts`；AC-004、AC-005、AC-006、AC-007（路由部分）、AC-011、AC-013（客户端口 404 部分）、AC-052（并发 wait）、AC-055（固定文字引用）。
- **规模**：约 7 个源文件加测试。

### S7 代理接口与代理命令

- **目标**：监听 C 的路由（含外部事件）与无依赖的 `agent-cli/portal.mjs`。
- **涉及文件**：`src/http/agent/{routes,auth}.ts`、`agent-cli/portal.mjs`、测试。
- **对外接口**：

```ts
export function buildAgentRoutes(f: AgentFacade): RouteTable;                      // 鉴权：Bearer 链接密钥；/agent/events 契约见 eng-spec §3.2
// CLI：node portal.mjs ask|say|send-file|register|event|whoami；退出码 0/2/3/4 见 eng-spec §3.2
```

- **依赖**：S0（桩）。
- **测试与验收**：`npx tsx --test tests/integration/agent-routes.test.ts tests/integration/agent-cli.test.ts`（CLI 以子进程对测试服务运行；ask 单次阻塞用 1 秒配置）；AC-013、AC-014（命令侧）、AC-015、AC-016、AC-025（register 返回完整地址）、AC-046（接口侧）。
- **规模**：约 5 个文件加测试。

### S8 管理接口、登录防暴力与 SSE

- **目标**：监听 B 的全部管理路由、登录失败全局延迟与锁定、Origin 与 Host 校验、SSE。
- **涉及文件**：`src/http/admin/{routes,login,sse,files,merge}.ts`、`src/http/static.ts` 与测试。
- **对外接口**：

```ts
export function buildAdminRoutes(f: AdminFacade, auth: LoginGuard): RouteTable;
export interface LoginGuard { attempt(password: string, clock: Clock): Promise<{ ok: true; cookie: string } | { ok: false; status: 401 | 429; delayMs: number }> }
export function serveStatic(root: string, urlPath: string): { path: string } | null;   // 路径防护 §4.9
```

- **依赖**：S0（桩）。打开本机软件用可注入的 `opener`（测试替身断言参数与白名单）。
- **测试与验收**：`npx tsx --test tests/integration/admin-auth.test.ts tests/integration/admin-routes.test.ts tests/unit/login-guard.test.ts tests/unit/static.test.ts`；AC-023、AC-024、AC-032（接口侧）、AC-033（接口侧）、AC-035、AC-038（接口侧）、AC-039、AC-053、AC-059、AC-060（接口侧）。
- **规模**：约 7 个源文件加测试。

### S9 管理台前端

- **目标**：无构建的管理台：agent 一览、新建链接、链接详情（含产物可见范围说明、往来文件、合回确认层、暂停恢复）、求助收件箱、通知控件、登录与设置。
- **涉及文件**：`web/admin/{index.html,app.mjs,api.mjs,inbox-logic.mjs,notify.mjs,views/*.mjs,style.css}`、`tests/unit/inbox-logic.test.ts`、`tests/e2e/admin-smoke.test.ts`（无头 Chrome）。
- **对外接口**：`inbox-logic.mjs` 导出纯函数 `nextUnanswered(state)`、`canSend(state)`、`buildAnswers(state): AskAnswer[]`；页面只经 `/admin/api`（eng-spec §3.3）。
- **依赖**：S0（api 类型）；联调依赖 S8，开发期用 S0 的桩服务。界面以定稿原型为准，原型未覆盖的界面以设计 §7.1 文字为准，按原型风格最小实现。
- **测试与验收**：`npx tsx --test tests/unit/inbox-logic.test.ts`；`npm run test:e2e -- admin-smoke`（列宽逐列一致、标签页、横幅与计数显隐、红条、通知替身调用）；AC-017、AC-018、AC-019、AC-030（界面侧）、AC-038（界面侧）。
- **规模**：约 8 个文件。

### S10 浏览器对话页

- **目标**：`<链接>/chat`：文字对话、上传、下载、产物链接，走与 AI 同一组客户端接口。
- **涉及文件**：`web/chat/{index.html,chat.mjs,style.css}`、测试。
- **依赖**：S0；联调依赖 S6。
- **测试与验收**：`npx tsx --test tests/integration/chat-page.test.ts`（对 S6 桩服务收发）；AC-040。
- **规模**：3 个文件加测试。

### S11 prd 场景与局域网预览工具

- **目标**：prd 场景的全部内容；重写遵循 dw-prd 页面批注层保存契约的局域网预览服务，写回后上报外部事件。
- **涉及文件**：`scenarios/prd/{scenario.json,instruction.md,client.md}`、`scenarios/prd/tools/serve.mjs`、`tests/integration/serve-tool.test.ts`、`tests/fixtures/dw-prd/*`（从 dw-prd 页面批注层真实请求序列固化）。
- **对外接口**：`node serve.mjs --root <目录> --port <端口> --allow-cidr <网段>... [--agent-config <.portal/agent.json>]`；写回契约（HEAD 取 `x-proto-version`、POST `save` 带 `If-Match`）与事件上报见 eng-spec 附录 D。（括注：当时口径为服务自我后台化、由代理启动；现行由门户按 `hosted_service` 托管、只前台运行，见 eng-spec §4.13 与附录 D。写回契约当时为整页写回；现行为 `/__anno/*` 并新增必填参数 `--dw-prd`，见 eng-spec FR-063。）
- **依赖**：S0（场景类型）；事件接口契约取 eng-spec §3.2，测试里用桩接口服务。
- **测试与验收**：`npx tsx --test tests/integration/serve-tool.test.ts`（来源网段外 403、Origin 不同源 403、路径越界 404、写回原子、20 秒去抖后只上报一次且文字不含批注内容，假时钟）；场景文件经 S1 的 `validateParams` 与 `renderTemplate` 通过（未知变量为零）；AC-042（场景目录）、AC-046（场景侧）。
- **规模**：约 6 个文件。

### S12 装配、部署与端到端

- **目标**：把各片装配成运行的服务；launchd 模板；命令行；端到端用例。
- **涉及文件**：`src/core/portal.ts`、`src/main.ts`、`src/cli.ts`、`deploy/{com.agent-portal.plist.tpl,README.md}`、`tests/e2e/prd-flow.test.ts`、`scripts/*`（可选）。
- **对外接口**：`node src/main.ts` 启动三个监听；`cli.ts` 子命令 `init-admin`、`check-config`、`check-firewall`。
- **依赖**：S1–S8、S11 已合入；S9、S10 的静态文件挂载。
- **测试与验收**：`npm run typecheck && npm test && npm run test:e2e`；AC-041、AC-043，另回归 AC-001…AC-060（依赖真实外部的 AC-044、AC-045、AC-061 单列「未执行」）；plist 经 `plutil -lint` 通过且含 `PATH`。
- **规模**：约 7 个文件。

### S13 真实 dwc 联调（含真实预览联调）

- **目标**：在真实 dwc 上验证限定、守则、全局说明与入站放行；固化真实输出夹具；验证局域网预览。
- **前置**：dwclaude 的限定与入站能力已合入；**管理员在宿主一次性执行 `dwc install --system` 并声明端口池**（eng-spec §8.4）；对 `workspaces/` 做 `dwc grant`；服务从 launchd 常驻。
- **涉及文件**：`tests/real/*.test.ts`、`tests/fixtures/dwc/*`（补抓带限定与入站的 run 输出）、`docs/report/联调报告.md`（实现后新建）。
- **依赖**：S12；上述前置。
- **测试与验收**：`npm run test:real`；AC-044、AC-061；报告逐条列通过、失败、未执行，失败的回流为缺陷修复任务；防火墙配置写法与自检路径以实际为准回写 eng-spec §8.4。
- **规模**：约 3 个文件（测试、夹具、报告）。

### S14 WorkBuddy 实测

- **目标**：用测试链接让真实 WorkBuddy 完成报到、发话、等回复、传图、收文件；据实测调整人/AI 判据与说明措辞。
- **前置**：S12 已部署到可从对方电脑访问的地址；**需用户安排 WorkBuddy 与测试机**。
- **涉及文件**：`tests/fixtures/workbuddy/*`（入口请求头记录与执行轨迹，脱敏）、对 `core-text/client-protocol.md.tpl` 与判据的调整（回归 AC-004）。
- **依赖**：S12。
- **测试与验收**：AC-045 逐项记录；说明措辞改动后重跑 `npx tsx --test tests/unit/entry.test.ts`。
- **规模**：约 2 个文件。

## 3. 合并顺序与门禁

1. S0 先合；其余片各自通过本片验收命令与代码评审门后合入 `main`，顺序不限，每次合入后跑 `npm run typecheck && npm test`。
2. 文件归属冲突（两片都想改同一文件）MUST 停下回报主会话，不自行解冲突。
3. S12 合入后跑全量与端到端；S13、S14 的「未执行」项在发布前必须有结论。
4. 每片合入时核对：未改 `docs/spec/` 与 `docs/decisions/`；新增文字类产物有行为验证；`.tmp/` 已清理。
