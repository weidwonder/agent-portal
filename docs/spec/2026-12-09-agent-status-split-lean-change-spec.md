---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-09'
authority_refs:
  - '管理台对话状态与代理状态这组变更的取舍与理由（需求与验收的家在设计 §7.1「两项状态」与 core-eng-spec FR-029、§4.11、AC-038）'
---

# Lean Change Spec（一页）— 管理台对话状态与代理状态分开显示

- **Issue / 链接**：N/A（拍板人 weidwonder 经派发任务书给出）；业务口径现行在设计 §7.1「两项状态」（过稿的 `docs/spec/2026-12-09-agent-status-split-PRD.md` 已归并、归档），界面是 `docs/spec/2026-12-09-agent-status-split-prototype.html`
- **Owner**：solo
- **写作进度**：Done（实现完成，验证已跑）
- **Triage 复核**：AI/LLM 行为？否　鉴权/安全/设备？否　跨服务/迁移/不可逆？否　指标/规则/对外承诺？否
  - borderline：第 4 问。删除管理接口的 `display_status` 是对外字段变化，但唯一读取方是本仓库的管理台，判否；兼容取舍已由拍板人定为不兼容。

## 改什么（现状 → 期望）

现状：管理台只有一个由链接、求助、回合合成的徽章，代理重试与没起来没有取值，重试中显示「代理在干活」后跳回「等待对方打开」；接管、排队、暂停另挂标。
期望：一览与详情分两项显示对话状态与代理状态，按两类分开筛选，代理状态带重试进度与失败原因，状态变化推送重绘。

- FR-001 — 管理接口一览行与详情删除 `display_status`（连同只为单挂标而设的一览行 `mode`、`paused` 与详情 `queued`），新增 `chat_status`、`agent_status`、`agent_info`，取值与推导按 core-eng-spec §4.11。
- FR-002 — 回合调度提供 `agentLive(id) = {starting, queued, retry_at?}`（不限并发时同样记下 `starting`）与 `retryLimit`；`setTurn` 每次写入、失败转入重试、占到名额进入起会话、管理员重试都发 `link_updated`；写入顺序先写原因与时间、后改状态，细则见 eng-spec §4.11。
- FR-003 — 一览「对话」「代理」两列、两组筛选（取交集，计数按另一组当前选择）、筛空可清除；重试中徽章后跟「第 n/m 次 · 时间」，重试中与没起来悬停显示失败原因；接管、排队、暂停不再单挂标。
- FR-004 — 详情标题栏两枚带名称的徽章，「代理与会话」卡对话状态与代理状态两行（代理状态带附带说明），没起来时对话列顶部横幅带原因与「重试起会话」；详情在求助新增、答复、取消时重新取数。
- FR-005 — `GET /links?status=all` 只表示连同已隐藏的已结束链接一起返回，不再按状态筛选。

## 为什么
见已归档的 `2026-12-09-agent-status-split-PRD.md` §背景：拍板人重试起会话时看不出代理没起来。

## 具体改动点
- `src/engine/status.ts` — `deriveDisplayStatus` 拆为 `deriveChatStatus` 与 `deriveAgentStatus`；`AgentLive` 类型
- `src/types/link.ts`、`src/types/api.ts` — `ChatStatus`、`AgentStatus`、`AgentInfo`；`LinkRow`、`LinkDetail` 字段
- `src/engine/turns.ts` — `agentLive`、`retryLimit`；`setTurn`、`onFailure`、占到名额后推送；`onFailure`、`setRunnerFailed`、核验失败与 `finish` 的写入顺序
- `src/core/admin.ts` — `row` 推导两项、`agentInfo`、`lastFailure`；`listLinks(scope)`
- `web/admin/views/util.mjs` — `CHAT`、`AGENT`、`chatBadge`、`agentBadge`、`agentNote`、`retryShort`、`failureText`；删 `STATUS`、`badge`、`modeTag`、`queueTag`
- `web/admin/views/list.mjs`、`detail.mjs`、`style.css` — 界面

## 影响范围 / 不做什么
- 影响：管理接口两个响应的字段、管理台一览与详情、回合调度的推送次数（每次回合状态写入多一条 `link_updated`）。
- **不做**：不改重试次数、间隔、排队、暂停、求助、接管的规则；不改对方看到的任何文字；「待接管时这一轮失败会一直停在待接管」只改附带说明，规则本身进 `docs/TODO.md`。
- 既有系统清单：`src/engine/status.ts#deriveDisplayStatus`（被取代）；`src/engine/turns.ts` 的 `retryAt`、`starting`、`queued`（只读暴露）、`onFailure`、`setTurn`；`src/engine/lifecycle.ts#retryRunner`（写 `runner_retry`「管理员重试起会话」，失败原因要排除它）；`src/engine/asks.ts#raiseAlert`（告警同时写链接事件 `alert:<码>`）；`src/core/admin.ts#row`、`listLinks`、`linkDetail`；`src/http/admin/routes.ts:152`；`web/admin/views/purge.mjs:27`（依赖 `status=all`）；`web/admin/views/{util,list,detail}.mjs`；core-eng-spec §2.2 类型、§3.3 管理接口、§4.11、FR-029、AC-038；设计 §3.2、§3.3（排队数）、§7.1。`onFailure`、`finish` 的计数规则与丢弃会话见 `docs/spec/2026-12-09-seat-repick-lean-change-spec.md`，本页只定写入顺序。
- 本次补的卡片：`engineering-context/cards/agent-portal/管理台状态.md`（新域卡）与 registry 一行。

## 兼容取舍（用户拍板，定稿前必填）
- 管理接口删除 `display_status`（及一览行 `mode`、`paused`，详情 `queued`）、`GET /links?status=<显示状态>` 不再筛选 —— 谁在依赖：仅本仓库管理台与测试 —— 用户决定：不兼容 —— 确认于 2026-12-09 —— 拍板人 weidwonder
- 一览与详情不再在徽章旁单挂「已接管 / 待接管 / 排队中」标与「已暂停」徽章 —— 谁在依赖：管理员的阅读习惯 —— 用户决定：不兼容，并入代理状态（CHANGELOG 由第 1 行的不兼容条目一并写明） —— 确认于 2026-12-09 —— 拍板人 weidwonder

## 过稿记录
- 2026-12-09｜已定稿（业务内容即 PRD 与原型）｜拍板人 weidwonder｜PRD 与原型过稿、6 个拍板问题按推荐执行；本页的技术部分未另行过目。
- 2026-12-09｜拍板人 weidwonder 确认：复核中当场定的三处细节（最后活动含代理与系统消息、重启后计数保留并显示即将重试、原因未记录）同意；本页技术部分不必单独过目；待接管中断另开任务；PRD 归并进设计 §7.1；FR-006 与代码不一致由实现方查清后定以哪边为准（结论：以实际行为为准，FR-006、AC-008 改为对方消息或管理员插话起代理，理由见取舍记录 A-11）。
- 2026-12-09｜代码评审门通过｜对象面 P，轴 {A 规范, B 忠实, C 残留, D 文档}，基线 f4b714d｜首轮 P0 0、P1 5（推送断言恒绿、重试时间断言漂移、文档 3 处）已修，P2 已修；复跑 P0 0、P1 0，P2 9 处已修；存疑 1 条未改：回合完成走「已交付轮次」分支时不清零重试次数，可能显示「重试中」而不是「排队中」，待 fix/seat-repick 合入后复看（复看结论见下一行）。
- 2026-12-09｜代码评审门通过（合入 main 88f054f 之后的增量）｜对象面 P，轴 {A, B, C, D}，基线 504f164｜复看结论：seat-repick 后起会话与续聊成功清掉下次重试时间、计数到回合完成才清零，等名额的链接会显示成「重试中 · 即将重试」——改为排队判在重试之前（拍板过稿的 PRD 是重试在前，此处对调按派发任务书「给出结论并处理」执行，提请拍板人知悉）；回合完成先清零再写空闲；「已交付轮次」分支本身不清零是对的（没有完成新回合），它的真实问题是待发消息卡住，属存量，进 `docs/TODO.md`。合入后一条用例偶发失败的根因是先改状态后写原因，已调换写入顺序。首轮 P0 0、P1 5（写入顺序无判红用例；原型推导顺序、设计 authority_refs、FR-006 与设计矛盾、Lean 以归档 PRD 为依据），全部已修，P2 已修；复跑 P0 0、P1 1（设计 §3.1 ③ 仍写只有对方首条消息起代理）已修，P2 已修；存疑：门户重启时名额已满的链接显示排队中而不是 PRD 写的重试中（同上对调）。

## 替换清单（本次淘汰了什么）

| 被取代物 | 类型 | 取代者 | 处置 | 保留理由 + 到期日 |
|---|---|---|---|---|
| `deriveDisplayStatus`、`DisplayStatus`、`StatusOptions` | 函数 / 类型 | `deriveChatStatus`、`deriveAgentStatus`、`ChatStatus`、`AgentStatus`、`ChatStatusOptions` | 删除 | — |
| `LinkRow.display_status`、`LinkDetail.display_status` | 接口字段 | `chat_status`、`agent_status`、`agent_info` | 删除 | — |
| `LinkRow.mode`、`LinkRow.paused`、`LinkDetail.queued` | 接口字段（只为单挂的接管、暂停、排队标而设） | 代理状态；详情读 `link.mode`、`link.paused`；一览排队数仍读 `LinkRow.queued` | 删除 | — |
| `listLinks` 按显示状态筛选 | 接口行为 | 页面上两组筛选 | 删除 | — |
| 管理台 `STATUS`、`badge`、`modeTag`、`queueTag`、单组 `FILTERS`、「代理没有起来」小字 | 前端 | `CHAT`、`AGENT`、`chatBadge`、`agentBadge`、两组筛选、横幅 | 删除 | — |

## 验收标准
验收项见 core-eng-spec AC-038 与设计 §7.1「两项状态」。
- [x] AC-001 两项状态推导与优先级（含「重试次数大于 0 本身不算重试中」「门户重启后即将重试」）—— 满足：FR-001
- [x] AC-002 起会话失败：一览 `agent_status=retry`、`agent_info.retry` 第 1/3 次与下次时间、失败原因；有推送；用尽后 `failed` 带原因；对话状态一直是对话中；管理员重试后启动中 / 干活中再到空闲 —— 满足：FR-001、FR-002
- [x] AC-003 `agentLive` 给出 `retry_at`；进入起会话、发出、开始干活各有推送 —— 满足：FR-002
- [x] AC-004 一览两列、两组筛选与联动计数、筛空清除、重试简写与悬停、不单挂标 —— 满足：FR-003
- [x] AC-005 详情两枚带名称徽章、两行状态与附带说明、没起来横幅与重试、求助事件重取 —— 满足：FR-004
- [x] AC-006 清除已结束链接仍经 `status=all` 取到隐藏的旧链接（既有用例） —— 满足：FR-005

## 如何验证
- [x] `npm test`（unit + integration）全过：`tests/unit/status.test.ts`、`tests/integration/turns.test.ts`、`tests/integration/portal-lifecycle.test.ts` 的新增用例
- [x] `npm run test:e2e` 全过：`tests/e2e/admin-smoke.test.ts` 的新增与改写用例
- [x] `npx tsc --noEmit`
- [x] **代码评审门**：见过稿记录「代码评审门」两行

## 回滚方式
revert 本分支的合并提交；无数据迁移，链接记录与事件日志格式不变。
