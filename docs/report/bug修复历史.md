---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-11-28'
authority_refs:
  - 'web/admin/'
  - 'web/chat/'
---

# agent-portal bug 修复历史

> 追加式账本，条目格式固定；修 bug 前先按关键词检索这里。

### [2026-11-28] 管理台登录页标题栏出现「退出」按钮
- 根因：退出按钮在外壳里无条件创建，路由只在未登录时隐藏了导航，没管退出按钮。
- 处理方案：退出按钮跟导航一起按登录态显示（未登录 hidden，登录后显示，退出后再隐藏）。
- 修复版本：0.0.0（分支 fix/admin-ui）
- 回归测试：tests/e2e/admin-smoke.test.ts「未登录：标题栏没有退出按钮与导航；登录后才出现」
- 测试样本：无（管理员口头反馈）

### [2026-11-28] 一览页顶部出现空的黄色横幅
- 根因：`.ap-alert{display:flex}` 等类选择器设置了 display，作者样式压过浏览器对 `[hidden]` 的默认 `display:none`，hidden 属性对这类元素无效；座位里的 DOM 替身不解析样式，测试一直是绿的。对话页 `#pending{display:flex}` 同样有这个问题。
- 处理方案：管理台与对话页样式各加全局 `[hidden]{display:none !important}`，新增元素不必逐个补规则；回归测试直接检查样式文件。
- 修复版本：0.0.0（分支 fix/admin-ui）
- 回归测试：tests/e2e/admin-smoke.test.ts「样式：[hidden] 全局压过任何类选择器上的 display」「对话页样式同样有全局 [hidden] 规则」
- 测试样本：无（管理员口头反馈）

### [2026-11-28] 新建链接点「创建」没有反馈，管理员点了两次建出两条
- 根因：创建期间界面没有任何进行中的表现（只在请求期间禁用按钮，文字不变、也没有 loading），而准备工作区要几秒；服务端对同一个请求的重复提交没有任何去重，连点或重发就是两条链接。
- 处理方案：按钮禁用并显示「创建中…」；管理台每个新建弹层生成一个 request_id 随请求提交，服务端按它去重（并发与 10 分钟内重发都返回同一份结果，失败不占用编号）。
- 修复版本：0.0.0（分支 fix/admin-ui）
- 回归测试：tests/e2e/admin-smoke.test.ts「点「创建链接」后按钮禁用并显示进行中文字，连点只发一次请求」；tests/integration/create-idempotent.test.ts（并发同编号只建一条、无编号各建各的、失败不占编号、编号格式）
- 测试样本：无（管理员口头反馈）

### [2026-11-28] 点「发一条测试通知」只有页顶一条横幅，没有系统通知
- 根因：两处。其一，通知本来只有浏览器 Notification 一条路，没有宿主侧的 macOS 系统通知（管理员要的是后者）；其二，浏览器通知开关默认是开的，但授权只在手动拨动开关时才申请，开关一直开着就永远停在「未询问」，提醒时静默跳过且没有提示；测试通知还依赖事件流回显，连接断了就连页内提醒也没有。
- 处理方案：宿主侧订阅事件总线，新求助与所有告警（含求助超时升级）经固定脚本的 osascript 弹系统通知（darwin、可配置关闭、失败写 events.log），新增 `POST /admin/api/notify-system-test` 并由测试按钮同时触发；前端在登录后第一次点击与点测试按钮时申请浏览器授权，未授权时提示怎么授权，事件流无回显时页面自己演示。
- 修复版本：0.0.0（分支 fix/admin-ui）
- 回归测试：tests/unit/sysnotify.test.ts、tests/integration/system-notify.test.ts（新求助、升级、告警、关闭、失败、接口鉴权）；tests/unit/notify.test.ts「开关默认开着但浏览器还没授权」等；tests/e2e/admin-smoke.test.ts「管理台界面缺陷回归（问题 3：通知）」
- 测试样本：无（管理员口头反馈：「我本意是走 mac 系统的通知」）
