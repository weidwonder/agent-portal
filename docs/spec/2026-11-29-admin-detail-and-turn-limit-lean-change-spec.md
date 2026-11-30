---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-11-29'
authority_refs:
  - 'LinkLimits.daily_turns 取值与用量守卫对 null 的处理'
  - '管理台新建链接表单的用量上限输入'
  - '管理台链接详情页标题栏与对话区布局'
---

# Lean Change Spec — 每日轮次默认不限、管理台链接详情页布局

- **Issue / 链接**：N/A（拍板人 weidwonder 经派发任务书直接给出）
- **Owner**：solo
- **写作进度**：Done（验证命令已跑，见〈如何验证〉）
- **Triage 复核**：AI/LLM 行为？否　鉴权/安全/设备？否　跨服务/迁移/不可逆？否　指标/规则/对外承诺？否
  - borderline：第 4 问。每日回合上限的默认值由 50 改为不限，是管理员侧的成本护栏默认值，不是指标或对外承诺，拍板人已在任务书里明确要求，故判否；另三项上限不变。

## 改什么（现状 → 期望）

现状：`link_limits.daily_turns` 是必填正整数、默认 50，新建链接表单里有这个数。详情页标题栏的状态徽章落在标题栏正中，对话区最高 520px，插话框随页面滚走。
期望：每日回合上限不填即不限；详情页徽章紧跟标题，对话区一屏高、区内滚动、插话框贴底。

- FR-001 — `daily_turns` 允许 `null` 或缺省，表示不限；用量守卫遇到它既不暂停也不告警；其余三项上限规则不变。
- FR-002 — 配置校验接受 `link_limits.daily_turns` 为 `null`，默认值改为 `null`；建链接请求的 `limits.daily_turns` 接受 `null`，其余三项仍必须是正整数。
- FR-003 — 管理台新建表单每日回合数输入默认留空、占位「不填即不限」（配置里设了数字时占位显示「默认 N」）；留空提交不带该项，按配置默认（默认 `null` 即不限，场景清单若声明了上限则照场景），填正整数才设上限；其余三项留空同样走默认。
- FR-004 — 已存的链接记录里的数字保持原值，不迁移。
- FR-005 — 详情页标题栏依次为返回键、标题、状态徽章（紧跟标题），退出键在最右。
- FR-006 — 详情页对话列高度为视口减标题栏；消息列表在区内独立滚动，插话框固定在对话区底部；打开时滚到最新一条；新消息到达时停在底部附近才自动跟随，往上翻看时不打断并显示「有新消息」，点一下回到最新；右栏自己滚动；窄屏单列：对话列固定一屏高、只有对话列表在区内滚动，右栏接在其下随页面滚动，不在同一区域嵌套两层滚动。

## 为什么
成本护栏默认 50 对内部使用过紧，管理员希望默认放开、需要时再设；详情页的徽章位置偏离定稿原型（改回原型位置）；对话区高度与插话框贴底是对原型的有意改动（原型 `.ap-chat` 为 max-height:520px、插话框在区外），长对话要整页下拉才能插话。

## 具体改动点
- `src/types/link.ts`、`src/config/{load,validate}.ts`、`src/core/admin.ts`、`src/http/admin/routes.ts` — `daily_turns` 类型与校验放开 null，默认 null。
- `src/engine/usage.ts` — null 或缺省不拦。`src/engine/asks.ts` — 恢复时翻倍跳过 null。
- `web/admin/views/new.mjs` — 每日回合数占位文字；留空不带。
- `web/admin/views/detail.mjs`、`web/admin/app.mjs`、`web/admin/style.css` — 徽章进标题栏标题之内；对话区容器、滚动跟随与新消息提示；视图挂载后回调；一屏高与窄屏样式。
- `config.example.json`、两份 README、现行 eng-spec / test-spec / 设计文档 — 同步口径。

## 影响范围 / 不做什么
- 影响：新建链接的默认用量上限；管理台详情页。
- **不做**：不迁移已有链接；不改磁盘、单文件、往来总量三项；不改右栏内容；不改场景目录；不加「改上限」的新入口（详情页本就没有）。
- 既有系统清单：用量守卫 `src/engine/usage.ts#afterTurn`；恢复翻倍 `src/engine/asks.ts#applyUsageRestore`（旧代码不显示上限，无需改）；建链接校验 `src/core/admin.ts` 的 limits 循环；配置默认与校验 `src/config/load.ts`、`validate.ts`；详情视图 `web/admin/views/detail.mjs#renderDetail`；标题栏 `web/admin/app.mjs#route`。
- 本次补的卡片：无需新补（改动落在已读模块，registry 为起步态）。

## 兼容取舍（用户拍板）
- 新建链接未指定每日回合数时由 50 变为不限 —— 谁在依赖：管理员新建的链接 —— 用户决定：不兼容（直接改默认，旧记录保持原值） —— 确认于 2026-11-29 —— 拍板人 weidwonder（任务书原文：「已有链接记录里存着数字的保持原值，不迁移」）

## 过稿记录
- 2026-11-29｜拍板人经任务书给出全部需求与取值，本页未另行过目｜拍板人 weidwonder｜实现按任务书逐条落稿，合并前请他过目本页与评审结论。

## 替换清单（本次淘汰了什么）
| 被取代物 | 类型 | 取代者 | 处置 | 保留理由 + 到期日 |
|---|---|---|---|---|
| 配置默认 `daily_turns: 50`（load.ts、config.example.json、README、spec） | 配置默认值 | `null` | 删除 | — |
| 详情页 `.ap-chat{max-height:520px}` | 样式 | 一屏高与 flex 约束 | 删除 | — |
| 详情页 `headerExtra: barBadge`（徽章放标题栏额外区） | 视图接线 | 徽章在标题之内 | 删除（`headerExtra` 通道仍被一览页使用，保留） | — |

## 验收标准
- [x] AC-001 `daily_turns` 为 null 或缺省，连续 200 回合不暂停、不告警、不建系统求助；填 5 则第 5 回合暂停 —— 满足：FR-001
- [x] AC-002 配置里 null 通过、缺省得 null、0/-1/'x'/1.5 被拒、其余三项给 null 被拒；建链接 `limits` 同理（422） —— 满足：FR-002
- [x] AC-003 表单留空不带 `limits`（默认 null 即不限）；填 8 提交 8；配置默认为 null 时占位「不填即不限」、为数字时占位「默认 N」，其余三项占位仍为「默认 N」；非正整数拒绝 —— 满足：FR-003
- [x] AC-004 数字上限的链接行为不变（既有暂停、恢复翻倍用例全绿） —— 满足：FR-004
- [x] AC-005 徽章是标题栏标题的子节点且紧随标题，`#header-extra` 为空，退出键是标题栏最后一个子节点 —— 满足：FR-005
- [x] AC-006 消息列表是独立滚动容器且插话框在其外；样式契约（`overflow-y:auto`、无 max-height、整列 100vh、窄屏分支）；首次渲染滚到底；停在底部跟随、翻看不打断并亮提示、点提示回到最新 —— 满足：FR-006

## 如何验证
- [x] `npx tsc --noEmit` 无错；`npm test` 全过；`npm run test:e2e`（含 admin-smoke）全过。
- [ ] 真实 Chrome 排版（一屏高、窄屏不套两层滚动条）：座位沙箱不允许运行浏览器，已登记到覆盖度台账，留联调。
- [x] 代码评审门：轴集合 {A,B,C,D}，P0 无、P1 一条（表单留空恒发 null 会盖掉场景声明的上限）已修；摘要见合并记录，原报告在 `.tmp/admin-detail/回报.md`（不入库）。

## 回滚方式
`git revert` 本分支合并提交；配置里把 `link_limits.daily_turns` 写回数字即恢复旧默认。
