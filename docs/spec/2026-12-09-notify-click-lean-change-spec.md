---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-09'
authority_refs:
  - '宿主系统通知改用 terminal-notifier、点击打开管理台这组变更的取舍与理由（需求与验收的家在 core-eng-spec FR-014 / AC-019、§2.5 配置表）'
---

# Lean Change Spec — macOS 系统通知点击打开管理台

- **Issue / 链接**：N/A（拍板人 weidwonder 经派发任务书给出现象与方案）
- **Owner**：solo
- **写作进度**：实现完成，评审门已过（规范、忠实、残留轴无 P0/P1；文档轴 1 条 P1 已补覆盖度台账）；过稿记录里求助点击目标的改动待拍板人确认
- **Triage 复核**：AI/LLM 行为？否　鉴权/安全/设备？否　跨服务/迁移/不可逆？否　指标/规则/对外承诺？否
  - borderline：第 2 问。点击地址指向只监听回环的管理台，仍要登录；通知文字仍是不可信文本，只多一条参数传递路径（terminal-notifier），清洗规则不放宽，判否。

## 改什么（现状 → 期望）

现状：`src/engine/sysnotify.ts` 只经 `/usr/bin/osascript` 的 `display notification` 发通知，macOS 把它归在脚本编辑器名下，点击打开脚本编辑器，osascript 设不了点击动作。

- FR-001 — 宿主找得到 terminal-notifier（配置 `notify.notifier_path` 指定的绝对路径；不配时依次探测 `/opt/homebrew/bin/terminal-notifier`、`/usr/local/bin/terminal-notifier`）时用它发通知，参数数组不经 shell：`-title`、`-message`、`-group`、`-open`。
- FR-002 — 点击打开管理台（`listen.admin` 拼成的 `http://<回环>:<端口>/admin/`）：新求助与求助超时到求助收件箱 `#/inbox`（求助只在那里答，管理台没有单条求助的页面）；其他带链接的告警到该链接详情 `#/links/<链接编号>`；无链接的告警与测试通知到首页。链接编号须合 `lk_` 加 8 位小写十六进制，不合时当作没有链接。
- FR-003 — 分组：同一链接的求助通知（含求助超时）、同一链接的其他告警、同一类无链接告警各用一个分组，新通知替换同组旧通知。
- FR-004 — 标题与正文照旧经 `sanitize`（链接、令牌、长随机串占位，去控制字符，截断）；给 terminal-notifier 的文字首字符是 `- [ ( { < " ' \ /` 时换成全角，空串用占位，不能被它当成选项名或 plist 语法；点击地址与分组只由门户拼，不取通知文字。
- FR-005 — 找不到 terminal-notifier 时照旧经 osascript 发出，参数与行为不变；terminal-notifier 非零退出或起不来时记 `system_notify_failed` 并改用 osascript 发这一条；配置的路径不可执行时用 osascript，`events.log` 每个路径记一次。
- FR-006 — 可选配置 `notify.notifier_path`：缺省空串（自动探测），非空须是绝对路径，否则配置校验失败；重载即生效。
- FR-007 — `deploy/README.md` 写明 `brew install terminal-notifier`、首次授权与点击效果。

## 为什么

管理员收到「代理有事等你回答」后点通知，打开的是脚本编辑器，还要自己切到浏览器找管理台和那条求助。

## 具体改动点

- `src/engine/sysnotify.ts#createSystemNotifier` — 每次发送先找 terminal-notifier（`findNotifier`），找到就组装参数，失败或没找到走原 osascript 分支；新增 `notifierText`、`adminBaseUrl`、`clickUrl`、`notifierGroup`、`NOTIFIER_CANDIDATES`、`LINK_ID`；`SystemNotice` 加 `group`、`linkId`、`inbox`。
- `src/core/portal.ts#createPortal` 的 `announce` 与 `systemNotifyTest` — 按事件类型给出分组、链接与是否开收件箱；装配传 `notifierPath`、`adminUrl`；`PortalOptions.notifierExists` 供测试注入。
- `src/types/config.ts`、`src/config/load.ts`、`src/config/validate.ts`、`config.example.json` — `notify.notifier_path`。

## 影响范围 / 不做什么

- 影响：只影响宿主系统通知的发送方式与点击动作；浏览器内提醒、`events.log`、SSE 不变。
- **不做**：不新增管理台前端路由（不做单条求助的深链）；不自动安装 terminal-notifier；不用 `-sender` 冒充其他应用；不用 `-activate`、`-execute`；不改 `sanitize` 规则。
- 既有系统清单：`src/engine/sysnotify.ts#createSystemNotifier`、`#sanitize`；`src/core/portal.ts#createPortal`（`announce` 订阅 `help_new` 与 `alert`，`systemNotifyTest`）；`src/http/admin/routes.ts` 的 `POST /notify-system-test`（不改）与 Host 白名单 `127.0.0.1`、`localhost`、`[::1]`（`src/http/admin/routes.ts:48`）；管理台前端路由 `web/admin/app.mjs#route`（`#/links`、`#/links/<id>`、`#/inbox`、`#/settings`，未登录先登录、登录后按当前 hash 路由）；链接编号 `src/util/ids.ts#createIds` 的 `linkId`；配置解析 `src/config/load.ts#defaults`、`src/config/validate.ts#validateConfig`；卡片 `engineering-context/cards/agent-portal/装配与门面.md`。
- 本次补的卡片：`engineering-context/cards/agent-portal/装配与门面.md` 的「宿主系统通知」行与两条陷阱项。

## 兼容取舍（用户拍板，定稿前必填）

- 装了 terminal-notifier 的宿主上，系统通知改由它发出（系统里归在 terminal-notifier 名下、第一次要允许、点击打开管理台），同组旧通知被新通知替换 —— 谁在依赖：管理员看通知的习惯；没装的宿主不变 —— 推荐：不兼容（CHANGELOG `不兼容` 条目写旧、新与迁移；想保持旧行为的把 `notify.notifier_path` 指向不存在的路径） —— 用户决定：方案经派发任务书转达为已同意，本页未单独送审 —— 拍板人 weidwonder

## 过稿记录（拍板人表态，开始实现前必填）

- 2026-12-09｜方案（terminal-notifier 优先、找不到回落 osascript、可选 `notify.notifier_path`、点击按求助 / 链接告警 / 其他分流）由拍板人 weidwonder 同意，经派发任务书转达；落稿时求助的点击目标从「该求助或链接详情」定为求助收件箱（管理台没有单条求助页，链接详情里不能答求助），待拍板人确认｜拍板人 weidwonder

## 替换清单（本次淘汰了什么）

无。osascript 分支保留为没装 terminal-notifier 时的发送方式，不是被取代物。

## 验收标准

- [x] AC-001 探测到 `/opt/homebrew/bin/terminal-notifier`：参数数组恰为 `[路径, -title, 标题, -message, 正文, -group, 分组, -open, 地址]`；`/opt/homebrew` 优先，没有再用 `/usr/local` —— 满足：FR-001
- [x] AC-002 新求助点开 `/admin/#/inbox`；求助超时同样开收件箱且与求助同组；链接告警开 `/admin/#/links/<编号>`；无链接告警与测试通知开 `/admin/`；地址的主机端口取 `listen.admin`，`::1` 加方括号 —— 满足：FR-002
- [x] AC-003 编号格式不符（大写、长度不对、带 `../`、带 `/#/`、空串）时开首页、分组不带编号；分组名不合法时为 `agent-portal.misc` —— 满足：FR-002、FR-003
- [x] AC-004 分组：求助 `agent-portal.help.<编号>`、链接告警 `agent-portal.link.<编号>`、无链接告警 `agent-portal.alert.<告警码>`、测试 `agent-portal.test` —— 满足：FR-003
- [x] AC-005 标题或正文为 `-open`、`(a, b)`、`[x]`、`{a = b;}`、`<0a0b>`、引号、`\-open`、`/* */`、`--` 等时，参数个数与位置不变，文字首字符不是 `- [ ( { < " ' \ /` 或空白，点击地址不变；正文里的网址与令牌照旧占位 —— 满足：FR-004
- [x] AC-006 没装 terminal-notifier：osascript 参数与原用例一致；terminal-notifier 退出码非零：记 `terminal-notifier 退出码` 后改用 osascript 回 `sent`；两者都失败回 `failed` —— 满足：FR-005
- [x] AC-007 `notify.notifier_path` 指定的路径可执行时只用它；不可执行时用 osascript，连发两条只记一行 —— 满足：FR-005、FR-006
- [x] AC-008 配置：缺省 `notifier_path` 为空串；绝对路径通过；`terminal-notifier`、`./bin/tn`、数字、`null` 校验失败 —— 满足：FR-006
- [x] AC-009 `deploy/README.md`「系统通知」一节写明安装命令、首次授权与点击效果表 —— 满足：FR-007

## 如何验证

- [x] `npx tsx --test tests/unit/sysnotify.test.ts tests/unit/config.test.ts tests/integration/system-notify.test.ts`：全绿
- [x] `npm test`、`npm run test:e2e`、`npx tsc --noEmit`：全绿
- [ ] 宿主实机：`brew install terminal-notifier` 后在管理台「设置」点「发一条测试通知」，点通知打开管理台首页；建一条自测链接发起求助，点通知打开求助收件箱（座位内不装软件、不向门户发信号，留给管理员）
- [x] **代码评审门**：对象面 P，轴 A/B/C 合派一个子代理、D 一个；无 P0，P1 一条（宿主实机未验证未入台账）已补进 `docs/report/测试场景覆盖度.md`；P2 已改：异常日志带通知器名、链接编号正则改名不导出、CHANGELOG 空行、AC-019 与 test-spec 补全、events.log 类型括注、deploy 回落说明；未改：`announce` 抽函数、`defaultIsExecutable` 单测

## 回滚方式

卸载 terminal-notifier（`brew uninstall terminal-notifier`）或把 `notify.notifier_path` 指向不存在的路径即回到 osascript；代码回滚 revert 本分支合并提交。
