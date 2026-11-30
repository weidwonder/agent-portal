---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-11-30'
authority_refs:
  - 'web/shared/markdown.mjs 的消息渲染'
  - '管理台详情与对话页的消息气泡'
---

# Lean Change Spec — 对话消息按 Markdown 渲染

- **Issue / 链接**：N/A（拍板人 weidwonder 经派发任务书直接给出）
- **Owner**：solo
- **写作进度**：实现完成，评审门已过（见「如何验证」），待拍板人过目
- **Triage 复核**：AI/LLM 行为？否　鉴权/安全/设备？否　跨服务/迁移/不可逆？否　指标/规则/对外承诺？否
  - borderline：第 2 问。把不可信文本渲染成页面元素是安全敏感面，但不改变谁能做什么、也不改变敏感信息的保护范围；安全下限（不拼 HTML、协议白名单）写进验收并作评审门单独关注点。默认倾向：影响面说得清（两处前端 + 两条静态路径），走 Lean。

## 改什么（现状 → 期望）

现状：管理台详情对话区与对方浏览器对话页的消息按纯文本平铺（对话页只把裸网址变成链接），代理回复里的 Markdown 原样显示。
期望：两处气泡都按 Markdown 渲染。

- FR-001 — 在 `web/shared/markdown.mjs` 提供 `renderMarkdown(text, doc)`，返回 `div.md`：标题、段落、单个换行保留为换行、加粗/斜体/删除线、行内代码与代码块、有序/无序列表（含嵌套）、引用、分隔线、GFM 管道表（外包 `.md-scroll` 可横向滚动）、链接与裸网址自动成链接。无第三方依赖，不加载外部资源。
- FR-002 — 安全：文字一律不可信，只用 createElement/createTextNode 构建，不用 innerHTML；不支持原始 HTML（显示为文字）；链接只放行 http/https/mailto 与站内相对路径（不含 `//` 开头、含空白/控制字符/反斜杠、其他协议），不放行的整段写法显示为纯文字；http/https 链接 `target=_blank`，所有链接 `rel="noopener noreferrer"`；图片 `![]()` 显示为链接文字（地址不合规则显示为纯文字）；嵌套深度有上限；行内解析有单段上限（5000 字）与单条消息总量上限（6 万字），超出的段落按纯文字显示，避免未闭合标记造成二次方耗时。
- FR-003 — 对话页气泡（含系统消息）与管理台详情的对方、代理、管理员、系统消息气泡都渲染；文件附件等原有元素不变。
- FR-004 — 共享文件两处都取得到：客户端口新增 `GET /l/<令牌>/shared/<文件>`（经令牌解析），管理口新增 `GET /shared/<文件>`（免登录，同静态资源），都只提供 `web/shared` 下文件并沿用 `serveStatic` 路径防护。
- FR-005 — 样式 `web/shared/markdown.css` 两处页面都引用：代码块与表格横向滚动、长网址断行，颜色取各页面既有变量。

## 为什么
代理回复常带 Markdown；平铺显示难读。共享模块避免两处各写一套解析与安全规则（DRY）。

## 影响范围 / 不做什么
- 影响：`web/chat/`、`web/admin/views/detail.mjs`、`web/admin/index.html`、新增 `web/shared/`；`src/http/client/{routes,chat}.ts`、`src/http/admin/routes.ts` 各加静态路径。
- **不做**：不渲染图片与原始 HTML；不做语法高亮、任务列表、脚注、表格列对齐；不改服务端存储与发给代理的文本（只改显示）；不改管理员插话框与对话页输入框。
- 既有系统清单：`src/http/static.ts#serveStatic`（路径防护唯一实现）；`src/http/client/chat.ts#chatPageProvider`；`src/http/admin/routes.ts` 的 `statics` 路由；`web/chat/chat.mjs#mount/bubble`；`web/admin/views/detail.mjs#msgEl`。
- 本次补的卡片：无（registry 为起步态，改动落在已读模块）。

## 兼容取舍（用户拍板）
- 对话页导出的 `splitText` 被 Markdown 渲染取代，当场删除，其单测改为气泡渲染断言；无其他调用方。
- 气泡的 CSS `white-space: pre-wrap` 改为由 `.md` 控制（单个换行由 `<br>` 保留）。消息里连续空格、缩进不再原样保留（段落内会折叠）；代码块内仍原样。这是渲染 Markdown 的固有变化。
- 其余无兼容取舍。

## 过稿记录
- 2026-11-30｜拍板人经任务书给出全部需求，本页未另行过目｜拍板人 weidwonder｜实现按任务书逐条落稿，合并前请他过目本页与评审结论。

## 替换清单（本次淘汰了什么）
| 被取代物 | 类型 | 取代者 | 处置 | 保留理由 + 到期日 |
|---|---|---|---|---|
| `web/chat/chat.mjs#splitText`、`URL_RE` | 函数 | `renderMarkdown`（裸网址自动成链接） | 已删除 | — |

## 验收标准
- [x] AC-001 各语法渲染出对应元素与嵌套结构（`tests/unit/markdown.test.ts`）—— 满足：FR-001
- [x] AC-002 XSS 用例：`<script>`、`onerror` 属性、`<iframe>`/`<svg onload>`、`javascript:`/`data:`/`vbscript:`/`//host`/大小写与制表符变形链接、嵌在标题/引用/列表/粗体/代码块/表格里的 HTML，渲染结果只含白名单标签与属性、链接目标全部通过检查；深层嵌套与超长未闭合输入不抛错 —— 满足：FR-002
- [x] AC-003 对话页 `buildBubble` 与管理台详情冒烟：对方/代理/管理员气泡里出现 h2、li、table、pre、blockquote、带安全属性的链接，危险内容为文字，附件仍在 —— 满足：FR-003
- [x] AC-004 两个监听上 `shared` 文件 200、类型正确，目录穿越、目录本身、不存在、`/chat/shared/…` 一律 404，错误令牌 401 —— 满足：FR-004
- [x] AC-005 页面引用 `shared/markdown.css` 且能取到 —— 满足：FR-005

## 如何验证
- [x] `npx tsc --noEmit` 无错；`npm test`（651 条）与 `npm run test:e2e`（72 条）全过。
- [x] 代码评审门（2026-11-30）：轴集合 {A,B,C,D}（Lean 每参照物分组 1 个子代理；规范轴含安全专项）。P0 一条（超长消息行内解析二次方耗时）、P1 若干（单行三反引号吞后文、括号链接截断、紧凑列表在真实浏览器 tagName 大写下残留段落、文档同步缺口、回归测试盖不住真实规模）均已修并加回归用例；P2 记入回报，未处理项见回报。
- [ ] 真实 Chrome 里的排版（表格与代码块横向滚动、长网址断行、各角色气泡配色）：座位沙箱不能运行浏览器，留联调。

## 回滚方式
`git revert` 本分支合并提交。
