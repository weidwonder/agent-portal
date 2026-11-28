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
