# Capability Registry — 产品能力到权威代码实体的映射

> 精简骨架；完整字段说明与填写指南见 dw-code-facts skill 的 assets/context-layer/capability-registry.md。
> 代码事实层（"信哪个"）的核心资产，**每个装了本体系的项目都维护它**。人工确认。
> 事实以源码为准，PRD 仅作 scope + 业务语境。每条带 freshness 与理由链。
> 只剩【】占位行是**正常起步态**：内容按任务渐进补齐（见 references/代码事实纪律.md §4），
> MUST NOT 因为表是空的就告警、或退回裸 grep 找权威实现。
> 下面两张表**填哪张都算，解析器会合并**（表头首列命中 Capability/能力的表全部解析）：
> 三列是 MUST，十列表里的其余列是 MAY——缺列跳过不报错，没有 freshness 列的条目输出标注「未声明新鲜度」。
> **第三列 MUST NOT 省**——它是最小 schema 里唯一的防误用装置，省掉就挡不住"改错了那个"。

## 最小合法 schema（起步用这个）

| Capability | 权威实现 | 陷阱项（废弃或中间产物） |
|---|---|---|
| 选座规则 | src/runner/seats.ts#selectSeat | 在回合调度里自己按额度挑席位 |
| 对方可见的固定文字 | src/guard/texts.ts#T | 在 http/client、core/client、guard 之外的文件里直接写中文固定句 |
| 出站脱敏 | src/engine/outbound.ts#scanOutbound | 在各门面里各自做字符串替换 |
| 信封防伪 | src/tasks/compose.ts#neutralizeEnvelope | 在外部事件或交还同步里自造改写 |
| 端口池防火墙自检 | src/guard/firewall.ts#checkFirewall | 无 |
| 告警与 events.log 追加 | src/engine/asks.ts#raiseAlert | 直接调用 stores.events.log 写告警行 |
| 场景宿主动作执行 | src/core/actions.ts#createHostActions | 在场景工具或代理会话里自己 spawn 带凭据的命令 |
| 场景出站违禁词 | src/engine/forbidden.ts#forbiddenHits | 在门面里各自做词表匹配，绕过机密优先顺序 |
| 客户端来源 IP（受信反向代理） | src/http/router.ts#clientIp | 在门面或引擎里自己读 X-Forwarded-For / X-Real-IP |
| 预览地址 | src/core/vars.ts#previewUrl | 在 register、管理台或模板变量里各自拼端口地址或 /pv/ 地址 |
| 预览经门户转发 | src/http/client/preview.ts#forwardPreview | 把 Referer 转给预览服务、在预览服务里按 Referer 定位页面 |
| 预览独立主机的 Host 分流 | src/core/vars.ts#previewHostRole | 在路由里各自比较 Host 与 public_base |
| 本机直连判定（预览独立主机下的 `/pv/` 例外） | src/http/client/routes.ts#loopbackDirect | 只看 Host 是不是回环名 |
| prd 预览批注合并与写盘 | scenarios/prd/tools/serve.mjs#createPreviewServer（调 dw-prd preview.mjs 的 writeAnnotations，见 dependencies/dw-system.md） | 在 serve.mjs 里另写一份合并或整页写回 |
| 管理台对话状态与代理状态 | src/engine/status.ts#deriveAgentStatus（对话状态 deriveChatStatus；附带信息 src/core/admin.ts#agentInfo） | 在管理台视图里按字段自拼状态或另挂接管、排队、暂停标；把重试次数大于 0 当成重试中 |

## 能力表（完整形态）

| Capability | 业务含义 | 权威仓库 | 权威接口(含版本) | 废弃/中间产物替代 | 兼容窗口 | owner | 测试入口 | freshness(最近确认) | 理由链 |
|---|---|---|---|---|---|---|---|---|---|
| 【能力】 | 【含义】 | 【repo】 | 【POST /v2/xxx】 | 【旧接口不可用】 | 【切点】 | 【owner】 | 【测试入口】 | 【YYYY-MM-DD / PR】 | 【诞生压力】 |
