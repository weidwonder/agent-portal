---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-09'
authority_refs:
  - '从未完成过回合的会话失败后的重试：丢弃会话名与席位、重新选座'
  - '重试计数 start_failures 的清零时机'
---

# Lean Change Spec — 会话从未完成过回合就失败时，重试重新选座

- **Issue / 链接**：2026-12-09 现场，链接 lk_2ea8cd2e（拍板人 weidwonder 经派发任务书给出现象与期望行为）
- **Owner**：solo
- **写作进度**：实现完成，评审门已过（P0/P1 已处置），待拍板人过目兼容取舍与本页
- **Triage 复核**：AI/LLM 行为？否　鉴权/安全/设备？否　跨服务/迁移/不可逆？否　指标/规则/对外承诺？否
  - borderline：第 1 问。重试改为新起会话，代理会丢掉首个回合里没交付的会话上下文；但任务书与本批消息会原样重新发出，工作区文件保留，代理给对方的回答方式不变，判否。

## 改什么（现状 → 期望）

现状：起会话成功就把席位记进链接，之后每次起会话都用记下的席位；只有 `failed_to_start` 且运行器没带错误摘要时才丢弃会话名。会话拿到会话名后因席位额度用尽而失败（状态 `failed`），自动重试与管理员重试都在原席位续聊原会话，一直撞上同一原因。起会话成功还会把重试计数清零，起了就失败的会话因此永远用不尽重试。

期望：

- FR-001 — 运行器报告会话已结束（poll 得到 `failed` 或 `gone`）且链接从未完成过回合（`agent.turns === 0`）时，丢弃会话名、起始时间、日志路径与链接席位；下一次重试（自动退避与管理员重试）按当时额度重新选座并新起会话，不续聊原会话。
- FR-002 — 场景 `scenario.json` 固定了席位（`runner.seat`）时，重新起会话仍用固定席位，不读额度。
- FR-003 — 链接完成过至少一个回合后，会话失败照旧在原席位续聊原会话，不重新选座。
- FR-004 — poll 本身出错（取结果命令失败）、旧结果、补发失败时不丢弃会话名：这时会话可能仍在跑，丢弃会并行起第二个会话。
- FR-005 — 重试计数 `start_failures` 只在回合完成与管理员重试时清零；新会话起成功不再清零。起了就失败的会话按 5 秒、30 秒、2 分钟重试，用尽后置 `runner_failed`、告警并向对方交付 T12。

## 为什么

现场 lk_2ea8cd2e：门户读不到额度，按座位列表取了第一个席位 2nd（5 小时额度 0%）；会话拿到会话名后立即以「You've hit your 5-hour limit」失败，自动重试 3 次与管理员两次重试都在 2nd 上续聊，链接卡死，最后靠人工改 link.json 恢复。

## 具体改动点

- `src/engine/turns.ts#handleRunnerFailure` — 新增参数 `ended`；`ended && turns === 0` 时删 `session_name`、`started_at`、`log_path`、`seat`；删去只认 `detail === 'failed_to_start'` 的判断。
- `src/engine/turns.ts#safePoll` — poll 抛错时返回的快照带 `pollError`；`stepSending`、`stepRunning` 的 failed / gone 分支传 `ended = !pollError`。
- `src/engine/turns.ts#startIdle` — 起会话成功不再清零 `start_failures`。
- `src/runner/fake.ts` — 新增 `failSessions(n, detail)`、`failRunning(detail)`、`failPoll(n)`（测试用）。
- `tests/helpers/dwcStub.ts` — 新增 `exhaustedSeats`；`dwc quota`（额度命令不带 sub 前缀）改为按 `argv[1]` 认，此前额度输出从未被读到，`callsOf('quota')` 恒为 0。

## 影响范围 / 不做什么

- 影响：回合调度的运行器失败处置与重试计数；链接记录的 `seat` 在上述失败后暂时为空，下次起会话重新写入。
- **不做**：完成过回合的会话不换席位；不主动停旧会话（运行器已报告它结束）；不改选座规则本身；核验失败（`send_unverified`）后的管理员重试照旧向原会话重发；不迁移现有链接记录（已卡在旧会话上的链接，下一次会话失败时按新规则丢弃）。
- 既有系统清单：`src/engine/turns.ts#startIdle`（`link.seat ?? selectSeat`、起会话后写 `l.seat`）、`#handleRunnerFailure`、`#onFailure`（计数与退避）、`#safePoll`、`#finish`（回合完成清零计数）；`src/engine/lifecycle.ts#retryRunner`（管理员重试清零计数、置空闲后 tick）；`src/core/portal.ts#pickSeat` 与 `src/runner/seats.ts#selectSeat`（固定席位直接返回、不读额度）；`src/runner/dwc-parse.ts#parseResult`（`failed` / `failed_to_start` 的 detail 取 `error_summary`，没有才取状态词）；卡片 `engineering-context/cards/agent-portal/运行器.md`。
- 本次补的卡片：`engineering-context/cards/agent-portal/运行器.md` 的选座约束与陷阱项。

## 兼容取舍（用户拍板，定稿前必填）

- 从未完成过回合的会话失败（任何原因，不止 `failed_to_start`）后，重试新起会话并重新选座，不再续聊原会话 —— 谁在依赖：无外部调用方；代理丢掉首个回合里未交付的会话上下文，工作区文件与重新发出的任务书保留 —— 推荐：不兼容 —— 用户决定：【待拍板】 —— 拍板人 weidwonder
- 新会话起成功不再清零重试计数 —— 谁在依赖：无；起了就失败的会话由无限重试变为约 2.5 分钟后置 `runner_failed` 并告警 —— 推荐：不兼容 —— 用户决定：【待拍板】 —— 拍板人 weidwonder

## 过稿记录（拍板人表态，开始实现前必填）

- 2026-12-09｜待拍板：本页随实现一起交派发者验收，转拍板人过目；派发任务书已给出期望行为，未经拍板人本人表态，分支不合并｜拍板人 weidwonder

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

## 如何验证

- [x] `npx tsx --test --test-name-pattern='lk_2ea8cd2e|固定了席位|首个回合前会话失败|完成过回合的会话失败|取结果本身出错|failed_to_start' tests/integration/seat-alerts.test.ts tests/integration/turns.test.ts`：修复前 AC-001…AC-003 三条红，修复后 6 条全绿、连跑两次。
- [x] `npm run typecheck`、`npm test` 全量通过。
- [x] **代码评审门**：见最终报告。

## 回滚方式

还原本分支在 `src/engine/turns.ts` 的改动即可；链接记录字段不变，无数据迁移。
