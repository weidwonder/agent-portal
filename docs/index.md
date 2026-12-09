# agent-portal 文档索引

- [设计要点（用户拍板）](设计要点.md) — 13 条已拍板约束（含第 11 条补注）与第二个场景描述
- [设计（定稿）](spec/2026-11-28-agent-portal-设计.md) — 角色、进程、基础规范、守则与限定、管理员侧、外部依赖
- [核心 eng-spec](spec/2026-11-28-agent-portal-core-eng-spec.md) — 需求编号、数据模型、接口契约、回合调度算法、配置、安全不变量
- [测试方案](spec/2026-11-28-agent-portal-core-test-spec.md) — 分层、假运行器契约、验收项对应
- [Lean 变更：每日回合默认不限、详情页布局](spec/2026-11-29-admin-detail-and-turn-limit-lean-change-spec.md) — daily_turns 允许 null；详情页徽章位置与对话区一屏高滚动
- [Lean 变更：一览与详情加复制链接](spec/2026-11-30-list-copy-link-lean-change-spec.md) — 一览行与详情新增 url；复制链接按钮，结束态不显示
- [Lean 变更：对话消息按 Markdown 渲染](spec/2026-11-30-message-markdown-lean-change-spec.md) — 管理台详情与对话页共用 web/shared 渲染模块；不可信文本安全下限；两条 /shared 静态路径
- [变更说明：往来文件存到助手指定目录](spec/2026-11-30-transfer-dir-change-spec.md) — `transfer_dir` 声明、缺省取目录参数、都没有回落 data/；需求与验收见核心 eng-spec FR-057 / AC-075
- [变更说明：经公网反向代理访问](spec/2026-12-08-public-proxy-change-spec.md) — `trusted_proxies` 按 `X-Real-IP` 认来源、`preview_proxy` 预览经 `/pv/<预览密钥>/` 转发、公网预览说明；需求与验收见核心 eng-spec FR-060…FR-062 / AC-079…AC-081
- [变更说明：prd 预览的批注写回协议与预览独立主机](spec/2026-12-09-preview-anno-host-change-spec.md) — `serve.mjs` 改走 dw-prd 的 `/__anno/*` 并调用其 `writeAnnotations`、页面按 `anno-base` 找接口、`preview_public_base` 与 Host 分流；需求与验收见核心 eng-spec FR-063、FR-064 / AC-082、AC-083
- [变更 PRD：管理台对话状态与代理状态分开显示](spec/2026-12-09-agent-status-split-PRD.md) · [原型](spec/2026-12-09-agent-status-split-prototype.html) · [Lean 变更说明](spec/2026-12-09-agent-status-split-lean-change-spec.md) — 两项状态的取值与优先级、一览两组筛选、详情两枚徽章与没起来横幅、`display_status` 删除；推导细则见核心 eng-spec §4.11
- [Lean 变更：会话从未完成过回合就失败时重新选座](spec/2026-12-09-seat-repick-lean-change-spec.md) — 首个回合前会话结束、代理也没对外做过事时丢弃会话名与席位，重试重新选座；重试计数只在回合完成与管理员重试时清零；需求与验收见核心 eng-spec FR-046 / AC-056、§4.1
- [高保真原型（定稿）](prototype/agent-portal-原型.html) — 管理台、求助收件箱、链接说明页；含批注 u6–u33（一览与详情的状态显示以 2026-12-09 两项状态原型为准）
- [coding plan](plan/2026-11-28-agent-portal-coding-plan.md) — 可并行的实现切片、接口、依赖与验收命令
- [取舍记录](decisions/2026-11-28-agent-portal-取舍记录.md) — 全自动决定的取舍与否决方案；需求评审（双轴）43 条处置与已接受的残余风险
- [测试场景覆盖度](report/测试场景覆盖度.md) — 未执行与靠合成夹具的测试场景
- [bug 修复历史](report/bug修复历史.md) — 追加式账本：根因、处理方案、回归测试、样本；修 bug 前先按关键词检索
- [TODO](TODO.md) — 还没做的事
