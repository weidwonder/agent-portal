---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-09'
authority_refs:
  - '首个回合前会话结束时丢弃会话、重新选座这组变更的设计取舍与理由（需求与验收的家在 core-eng-spec FR-046 / AC-056、§4.1）'
---

# Lean Change Spec — 会话从未完成过回合就失败时，重试重新选座

- **Issue / 链接**：2026-12-09 现场，链接 lk_2ea8cd2e（拍板人 weidwonder 经派发任务书给出现象与期望行为）
- **Owner**：solo
- **写作进度**：实现完成，评审门已过（两轮，P0/P1 清零）；拍板人 2026-12-09 已过稿，兼容取舍均按推荐定为不兼容
- **Triage 复核**：AI/LLM 行为？否　鉴权/安全/设备？否　跨服务/迁移/不可逆？否　指标/规则/对外承诺？否
  - borderline：第 1 问。重试改为新起会话，代理丢掉首个回合里的会话上下文。只在代理还没对外做过任何事（没发话、没发文件、没求助、没跑宿主动作）时才换，此时任务书与本批消息原样重新发出、工作区文件保留，对方看到的与续聊无异，判否；做过事的照旧续聊。

## 改什么（现状 → 期望）

现状：起会话成功就把席位记进链接，之后每次起会话都用记下的席位；只有 `failed_to_start` 且运行器没带错误摘要时才丢弃会话名。会话拿到会话名后因席位额度用尽而失败（状态 `failed`），自动重试与管理员重试都在原席位续聊原会话，一直撞上同一原因。起会话成功还会把重试计数清零，起了就失败的会话因此永远用不尽重试。

期望：

- FR-001 — 运行器报告会话已结束（poll 得到 `failed` 或 `gone`）、链接从未完成过回合（`agent.turns === 0`）且代理没做过外部可见动作（见本页 FR-006）时，丢弃会话名、起始时间、日志路径与链接席位，并记链接事件 `session_discarded`（带旧会话名、席位、日志路径）；下一次重试（自动退避与管理员重试）按当时额度重新选座并新起会话，不续聊原会话。
- FR-002 — 场景 `scenario.json` 固定了席位（`runner.seat`）时，重新起会话仍用固定席位，不读额度。
- FR-003 — 链接完成过至少一个回合后，会话失败照旧在原席位续聊原会话，不重新选座。
- FR-004 — poll 本身出错（取结果命令失败）、旧结果、补发失败时不丢弃会话名：这时会话可能仍在跑，丢弃会并行起第二个会话。
- FR-005 — 重试计数 `start_failures` 只在回合完成与管理员重试时清零；新会话起成功不再清零。起了就失败的会话按 5 秒、30 秒、2 分钟重试，用尽后置 `runner_failed`、告警并向对方交付 T12。
- FR-006 — 首个回合完成前，代理经代理接口发话（`say`）、发文件（`send-file`）、求助（`ask`）或跑宿主动作（`action`，开跑即算）时，链接记下 `agent.acted_at`（与发话、发文件的存档写在同一链接锁临界区内）；新会话起成功时清掉它。有它时首个回合前结束的会话不丢弃，照旧续聊原会话，并记链接事件 `session_kept`（会话名、席位，提示该席位恢复前重试仍会失败）。理由：新会话不知道已发出的话与文件，求助答复与求助期间折叠给原会话的对方消息也到不了新会话。产物登记不算：重复登记只更新原记录；给管理员的提醒（`notice`）不算：只是提醒、有限频，重复一次无害。

## 为什么

现场 lk_2ea8cd2e：门户读不到额度，按座位列表取了第一个席位 2nd（5 小时额度 0%）；会话拿到会话名后立即以「You've hit your 5-hour limit」失败，自动重试 3 次与管理员两次重试都在 2nd 上续聊，链接卡死，最后靠人工改 link.json 恢复。

## 具体改动点

- `src/engine/turns.ts#handleRunnerFailure` — 新增选项 `{ ended }`；`ended` 且重读的链接 `turns === 0`、没有 `acted_at` 时记 `session_discarded` 事件，删 `session_name`、`started_at`、`log_path`、`seat`；删去只认 `detail === 'failed_to_start'` 的判断。
- `src/core/agent.ts#markActed` / `#noteActed` — `say`（经 `deliver`）与 `sendFile` 在存档所在的链接锁临界区内、`ask` 成功后、`runAction` 开跑前，`turns === 0` 且还没有 `acted_at` 时记下；`src/types/link.ts` 的 `agent` 新增 `acted_at`；`startIdle` 起新会话时清掉它；`handleRunnerFailure` 在不丢弃的首个回合前结束时记 `session_kept`。
- `src/engine/turns.ts#safePoll` — poll 抛错时返回的快照带 `pollError`；`stepSending`、`stepRunning` 的 failed / gone 分支传 `ended = !pollError`。
- `src/engine/turns.ts#startIdle` — 起会话成功不再清零 `start_failures`。
- `src/runner/fake.ts` — 新增 `failSessions(n, detail)`、`failRunning(detail)`、`failPoll(n)`（测试用）。
- `tests/helpers/dwcStub.ts` — 新增 `exhaustedSeats`、`failRunning()`；`dwc quota`（额度命令不带 sub 前缀）改为按 `argv[1]` 认，此前额度输出从未被读到，`callsOf('quota')` 恒为 0。

## 影响范围 / 不做什么

- 影响：回合调度的运行器失败处置与重试计数；代理接口的发话、发文件、求助、宿主动作在首个回合完成前多写一次链接记录；链接记录的 `seat` 在丢弃后暂时为空，下次起会话重新写入。
- **不做**：完成过回合的会话不换席位；不主动停旧会话（运行器已报告它结束）；不改选座规则本身；核验失败（`send_unverified`）后的管理员重试照旧向原会话重发；不迁移现有链接记录（也不为升级前已在跑的链接回填 `acted_at`：升级前已发过话、仍未完成首个回合的会话，升级后结束时会被丢弃）：已卡在旧会话上的链接，只有向旧会话续聊成功、随后取结果报告会话结束时才按新规则丢弃，续聊命令本身失败时照旧重试到用尽；额度读不到时重新选座仍取座位列表第一个，不避开刚失败的席位；做过外部可见动作的会话不自动换席位，持续失败时按原规则用尽重试、置 `runner_failed` 交管理员处理。
- 既有系统清单：`src/engine/turns.ts#startIdle`（`link.seat ?? selectSeat`、起会话后写 `l.seat`）、`#handleRunnerFailure`、`#onFailure`（计数与退避）、`#safePoll`、`#finish`（回合完成清零计数）；`src/engine/lifecycle.ts#retryRunner`（管理员重试清零计数、置空闲后 tick）；`src/core/agent.ts#createAgentFacade`（say、sendFile、ask、runAction）、`src/engine/asks.ts`（求助答复把待发对方消息置 `folded` 交给当前会话）；`src/core/portal.ts#pickSeat` 与 `src/runner/seats.ts#selectSeat`（固定席位直接返回、不读额度）；`src/runner/dwc-parse.ts#parseResult`（`failed` / `failed_to_start` 的 detail 取 `error_summary`，没有才取状态词）；卡片 `engineering-context/cards/agent-portal/运行器.md`。
- 本次补的卡片：`engineering-context/cards/agent-portal/运行器.md` 的选座约束与陷阱项。

## 兼容取舍（用户拍板，定稿前必填）

- 从未完成过回合、代理也没对外做过事的会话结束（任何原因，不止 `failed_to_start`）后，重试新起会话并重新选座，不再续聊原会话 —— 谁在依赖：无外部调用方；代理丢掉首个回合里的会话上下文（对方没看到任何东西），工作区文件与重新发出的任务书保留 —— 推荐：不兼容 —— 用户决定：不兼容（2026-12-09） —— 拍板人 weidwonder
- 新会话起成功不再清零重试计数 —— 谁在依赖：无；起了就失败的会话由无限重试变为约 2.5 分钟后置 `runner_failed` 并告警 —— 推荐：不兼容 —— 用户决定：不兼容（2026-12-09） —— 拍板人 weidwonder

## 过稿记录（拍板人表态，开始实现前必填）

- 2026-12-09｜过稿：拍板人认可本页与两条兼容取舍（均不兼容），「换席位重试入口」「读不到额度时避开刚失败的席位」暂不做｜拍板人 weidwonder

## 替换清单（本次淘汰了什么）

| 被取代物 | 类型 | 取代者 | 处置 | 保留理由 + 到期日 |
|---|---|---|---|---|
| `handleRunnerFailure` 里 `detail === 'failed_to_start' && turns === 0` 才丢会话名的分支 | 分支 | `ended && turns === 0` 时丢会话名与席位 | 删除 | — |
| `startIdle` 起会话成功时 `start_failures = 0` | 语句 | 只在 `finish` 与 `retryRunner` 清零 | 删除 | — |

## 验收标准

- [x] AC-001 读不到额度时选了座位列表第一个、该席位额度用尽：会话失败后重试按当时额度换到额度充足的席位新起会话，没有 send；回合完成后链接的席位与会话名是新的 —— 满足：FR-001
- [x] AC-002 场景固定席位：会话失败后重试仍用固定席位新起会话，不读额度 —— 满足：FR-002
- [x] AC-003 起了就失败 4 次：每次都新起会话、没有 send，第 4 次后 `runner_failed`，会话名与席位已清空；管理员重试按当时选座新起会话并交付回复 —— 满足：FR-001、FR-005
- [x] AC-004 完成过回合后会话失败：重试在原席位续聊原会话，不新起会话 —— 满足：FR-003
- [x] AC-005 首个回合中 poll 本身出错：会话名与席位保留，不并行起第二个会话 —— 满足：FR-004
- [x] AC-006 `failed_to_start` 的既有用例照旧通过 —— 满足：FR-001
- [x] AC-007 首个回合里代理经代理接口发话、发文件或求助后会话失败：链接有 `acted_at`，重试续聊原会话、不新起会话、席位不变、记 `session_kept`；跑宿主动作同样记下 `acted_at` —— 满足：FR-006
- [x] AC-008 首个回合里会话消失（gone）：丢弃会话名与席位、记 `session_discarded` 事件，重试新起会话 —— 满足：FR-001

## 如何验证

- [x] `npx tsx --test tests/integration/seat-alerts.test.ts tests/integration/turns.test.ts tests/integration/host-actions.test.ts`：修复前 AC-001…AC-003 三条红，修复后全绿；AC-007 在去掉 `acted_at` 判断或让 `markActed` 不写时变红；`seat-alerts.test.ts` 并行 6～10 份连跑全绿。
- [x] `npm run typecheck`、`npm test` 全量通过。
- [x] **代码评审门**：对象面 P + G，轴 A/B/C（合并一组）、D、E。第一轮 P1 两条（turns===0 不等于没做事；进度与勾选不实），已处置并复评通过；第二轮只有 P2，已当场处置大半，余项见下。
- 未处置 P2（交拍板或积压）：额度读不到时重新选座不避开刚失败的席位；`linkJson` 测试助手三处重复（存量）；旧结果、补发失败在 `turns === 0` 下的用例；dwc `unknown_name` 是否一定表示会话不存在、`dwc quota` 是否读缓存（待 dwc 侧确认）。

## 回滚方式

还原本分支在 `src/engine/turns.ts`、`src/core/agent.ts` 的改动即可；新增的 `agent.acted_at` 是可选字段，旧代码忽略它，无数据迁移。
