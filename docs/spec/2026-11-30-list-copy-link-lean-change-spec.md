---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-11-30'
authority_refs:
  - '管理台一览行与详情的 url 字段'
  - '管理台一览与详情的复制链接按钮'
---

# Lean Change Spec — 管理台一览与详情加「复制链接」

- **Issue / 链接**：N/A（拍板人 weidwonder 经派发任务书直接给出）
- **Owner**：solo
- **写作进度**：实现完成，评审门已过（P0/P1 已处置），待拍板人过目
- **Triage 复核**：AI/LLM 行为？否　鉴权/安全/设备？否　跨服务/迁移/不可逆？否　指标/规则/对外承诺？否
  - borderline：第 2 问。新增的 `url` 含对方令牌，但管理端本就能读到令牌（详情的 `link.token`），没有扩大任何人的可见范围；对方接口不新增字段，故判否，并用测试钉住「对方接口不含 url」。

## 改什么（现状 → 期望）

现状：管理员只能在新建链接成功那一刻看到地址，之后在一览与详情里拿不到，要重发只能重建。
期望：一览每行与详情标题栏有「复制链接」按钮，随时复制发给对方的地址。

- FR-001 — 一览行（`GET /links`）与详情（`GET /links/<id>`）新增 `url`，值同建链接返回的 `url`（`linkBase(link, cfg)`）；只经管理端返回，对方（客户端）接口不含该字段。
- FR-002 — 一览每行操作列在「查看」旁有小号「复制链接」按钮（图标 copy）；点击复制 `url`、提示「已复制」、不触发整行跳转；剪贴板不可用时弹出可选中的文本框供手动复制。
- FR-003 — 已过期与已收回的链接不显示该按钮；自测链接照常显示。
- FR-004 — 详情页标题栏操作区有同样的按钮（原先没有复制地址的入口），结束态同样不显示。

## 为什么
地址失效后复制无意义，所以结束态不显示；列表接口带 `url` 免去前端拼地址（拼地址要知道 `public_base`，那是服务端配置）。

## 影响范围 / 不做什么
- 影响：管理台一览与详情页，`LinkRow`、`LinkDetail` 两个管理端类型；详情标题栏 `#header-extra` 放复制按钮（徽章仍在标题之内，2026-11-29 spec 的 AC-005 文字同步）。
- **不做**：不动新建链接弹层（`new.mjs`）；不动「项目与分支」列；不给对方接口加任何字段；不加「复制那段话」到一览。
- 既有系统清单：`src/core/admin.ts#row` / `linkDetail`（`row` 读 `core.cfg()`，`createLinkOnce` 已用 `linkBase`）；`src/http/client/entry.ts#linkBase`（地址的唯一生成处）；`web/admin/views/list.mjs#rowEl`、`web/admin/views/detail.mjs#drawBar`、`web/admin/views/util.mjs`（新增 `copyText`、`copyLinkBtn`）。对方接口路由在 `src/http/client/routes.ts`，不改。
- 本次补的卡片：无需新补（registry 为起步态，改动落在已读模块）。

## 兼容取舍（用户拍板）
- 本次不改变任何既有可观察行为，无兼容取舍：只新增字段与按钮。

## 过稿记录
- 2026-11-30｜拍板人经任务书给出全部需求，本页未另行过目｜拍板人 weidwonder｜实现按任务书逐条落稿，合并前请他过目本页与评审结论。

## 替换清单（本次淘汰了什么）
| 被取代物 | 类型 | 取代者 | 处置 | 保留理由 + 到期日 |
|---|---|---|---|---|
| 无 | — | — | — | — |

## 验收标准
- [x] AC-001 `GET /links` 与 `GET /links/<id>` 的 `url` 等于建链接返回的 `url`；对方消息接口响应不含 `"url"` 键、不含完整地址 —— 满足：FR-001
- [x] AC-002 一览进行中行有 `[data-act=copy-link]`；点击写入 `url`、toast「已复制」、`stopPropagation` 被调用且路由不变；剪贴板抛错时出现只读文本框 `#ap-copy-box` 且内容为 `url`，可关闭 —— 满足：FR-002
- [x] AC-003 已过期、已收回行无按钮；自测行有按钮 —— 满足：FR-003
- [x] AC-004 详情标题栏 `#ap-detail-copy` 内有按钮，结束态为空 —— 满足：FR-004

## 如何验证
- [x] `npx tsc --noEmit` 无错；`npm test` 与 `npm run test:e2e` 全过。
- [ ] 真实 Chrome 里按钮排布（操作列 10% 宽放两枚小按钮是否换行）：座位沙箱不能运行浏览器，留联调。
- [x] 代码评审门（2026-11-30）：轴集合 {A,B,C,D}，P0 无；P1 两条（弹层文本框样式、覆盖度台账未登记）已修。

## 回滚方式
`git revert` 本分支合并提交。
