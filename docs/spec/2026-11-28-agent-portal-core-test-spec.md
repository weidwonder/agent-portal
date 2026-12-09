---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-09'
authority_refs:
  - '测试分层与各层的责任边界'
  - '假运行器的脚本化行为契约'
  - 'dwc 输出样本夹具的来源与固化方式'
  - '验收项 AC-001…AC-083 与测试位置的对应'
---

# agent-portal_测试方案

> 本文按 RFC 2119 解释关键词。需求与验收项编号见 `2026-11-28-agent-portal-core-eng-spec.md` §1.1 与 §11，测试资产纪律按 `dw-workflow` 的测试资产纪律。

## 1. 原则

1. **没有代理、没有额度也能验收核心**：全部核心逻辑用脚本化的假运行器验证；真实 dwc 与 WorkBuddy 只在最后两关。
2. **每个环节单独可测，长链路另有端到端**：存储、配置、场景、工作区、守则、运行器解析、引擎（回合、求助、接管、批注）、三个 HTTP 面、前端纯逻辑各有独立用例；端到端用例（AC-043）断言每个环节的中间产物，不只看终点。
3. **断言挂在契约上**：HTTP 响应、磁盘文件格式、运行器接口、事件；MUST NOT 用实现的算法重算期望值。
4. **时间与随机注入**：时钟、令牌、编号经注入点，测试用假时钟与固定种子；MUST NOT 用真实 sleep 等 20 秒、2 分钟。
5. **没执行 ≠ 通过**：依赖外部的验收项（AC-044、AC-045、AC-061）在报告里单列「未执行」，MUST NOT 记为通过。
6. **真实输入固化**：dwc 的 `run/send/result/stop/list` 真实输出、WorkBuddy 实测拿到的请求头与说明执行轨迹、dw-prd 页面批注层的真实请求序列，固化进 `tests/fixtures/<场景或来源>/`；含客户数据与凭据的不入库（`secrets/` 已 gitignore，脱敏副本入库）。

## 2. 工具与目录

- 测试运行器：`node:test`（Node 22 内置），不引入测试框架依赖；断言用 `node:assert/strict`。
- 类型检查：`tsc --noEmit` 是测试门的一部分。
- 目录：`tests/unit/`（纯函数与单模块）、`tests/integration/`（真实监听端口 + 假运行器 + 临时数据目录）、`tests/e2e/`（端到端）、`tests/fixtures/`、`tests/helpers/`（假时钟、假运行器脚本 DSL、临时目录与 git 夹具、HTTP 客户端）。
- 命令：`npm test` 跑 unit + integration；`npm run test:e2e` 跑端到端；`npm run test:real` 跑依赖真实 dwc 的用例（缺依赖时自动跳过并输出「未执行」清单）。

## 3. 假运行器契约

脚本化行为（`src/runner/fake.ts` 的 `FakeRunner` 暴露的 DSL；它在生产源码目录，但只由测试与装配传入，生产配置选不到 `fake`）：

| 能力 | 说明 |
|---|---|
| `reply(text, {afterMs})` | 回合结束时给出回复；时间由假时钟推进 |
| `runCommands([...])` | 回合内以本机命令的同样方式调用代理接口（ask、say、send-file、register、event），模拟真实代理行为 |
| `dropNextSend()` | 下一次 send 静默丢失（验证核验与重发） |
| `failStart(n)` / `failStop(n)` / `refuse(code)` | 起会话失败 n 次 / 接下来 n 次 stop 抛错 / 抛 RunnerRefused |
| `crash()` | 会话消失（poll 返回 gone） |
| `failToStart(n)` / `failSessions(n, detail)` | 接下来 n 次 start 返回会话名但会话随即失败：前者没有会话 id、之后 send 抛错；后者带会话 id、续聊后以同一原因再次失败（席位额度用尽） |
| `failRunning(detail)` / `failPoll(n)` | 正在跑回合的会话失败（之后可续聊）/ 接下来 n 次 poll 抛错（会话保持原状） |
| `writeFile(path, content)` | 回合内写工作区文件（磁盘占用、合回改动清单用） |
| `capabilities` | 可切换硬限定、入站放行是否可用 |
| `refuseInbound()` | 下一次 start 抛 `RunnerRefused('inbound_unavailable')`（端口池未装） |

假运行器与 dwc 运行器 MUST 通过同一组**运行器契约测试**（`tests/unit/runner-contract.test.ts`）：start 返回会话名；回合进行中 poll 为 running；结束后 round 加一且 reply 为最后一轮全文；send 在空闲时启动新回合；stop 后 poll 为 gone。dwc 运行器用「命令行替身」（一个按夹具回放输出的可执行脚本）跑同一组契约。

## 4. 分层与验收项对应

| 层 | 范围 | 验收项 |
|---|---|---|
| 单元 | 存储原子写与 JSONL 末行容错；配置解析与重载保留 last known good；场景加载与模板渲染（未知变量报错）；文件名清洗与路径防护；端口分配与释放；守则与全局说明文件的原子替换与权限；信封与批次合成及防伪改写；等待语模板与提问校验；状态推导；dwc 输出解析（固定样本）；选座规则（夹具额度）；敏感路径清除；出站路径遮蔽；固定文字表扫描；收件箱问答组件逻辑（纯函数） | AC-001 AC-002 AC-016 AC-017 AC-018 AC-027 AC-028 AC-031 AC-036 AC-037 AC-042 AC-047 AC-051 AC-055 AC-056 undefined AC-070 AC-071 AC-073 |
| 集成（真实监听端口 + 假运行器 + 临时数据目录 + 临时 git 仓库） | 建链接与工作区准备（含失败回滚、克隆排除）；客户端接口全部路由与错误码；入口人/AI 判据与请求头记录；回合调度（合并、核验重发、恢复）；求助全流程含续等、取消与 30 分钟兜底；接管与交还及兜底；插话；文件往来与删除；产物登记与端口校验；外部事件；用量上限与暂停；到期收回延期撤销清理；IP 锁、新 IP 通知与限流；多台电脑；出站脱敏；管理接口鉴权、Origin 校验与登录防暴力；彻底删除（状态门禁、数据与令牌 410、先停后删、批量部分失败、留痕）；合回改动清单与代提交；防火墙端口池自检；SSE 事件 | AC-003…AC-015 AC-019…AC-026 AC-029 AC-030 AC-032…AC-035 AC-038 AC-039 AC-040 AC-041 AC-046 AC-048…AC-054 undefined…AC-060 AC-074 AC-076 AC-077 |
| 前端冒烟 | 用无头 Chrome 打开管理台与对话页，对照原型截图核对结构（列宽逐列一致、标签页切换、横幅与计数的显隐、红条）；通知与提示音用可注入的假 `Notification` 与 `AudioContext` 断言被调用；新建链接的目录选择器面板结构 | AC-018 AC-019 AC-038 AC-040 AC-072 AC-078 |
| 端到端（假运行器） | 一条 PRD 链接全流程（AC-043），每个环节断言中间产物 | AC-043 |
| 真实依赖 | dwc 联调（AC-044）；真实预览联调（AC-061）；WorkBuddy 实测（AC-045） | AC-044 AC-045 AC-061 |

### 4.1 专项测试文件与验收项

| 测试文件 | 覆盖 | 验收项 |
|---|---|---|
| `tests/integration/admin-password.test.ts` | 改口令的成功、错误口令计入失败与锁定、规则校验、501 与 500、会话失效、配置文件只改一个字段、留痕不含口令与散列 | AC-062 AC-059 |
| `tests/integration/hosted-preview.test.ts` | 托管服务的起停时机、环境变量与密钥、退避重启与熔断告警、冷却、预览目录位置与日志链接防护、收回与到期时停止 | AC-063 AC-025 |
| `tests/integration/create-idempotent.test.ts` | `request_id` 并发与重发去重、失败不占编号、编号格式 | AC-064 |
| `tests/integration/expiry-alert.test.ts` | 到期提醒提前量（24 小时与总有效期 25% 取小）、延期后重算、同一阶段只记一次 | AC-033 |
| `tests/integration/seat-alerts.test.ts` | 单座位不读额度不告警，多座位读不到额度 1 小时内只告警一次 | AC-056 |
| `tests/unit/sysnotify.test.ts`、`tests/integration/system-notify.test.ts`、`tests/unit/notify.test.ts` | 宿主系统通知（osascript 固定脚本、terminal-notifier 参数数组与探测顺序、点击地址与分组、不可信文字不变成选项、回落 osascript、文字清洗、开关与失败只写 `events.log`）、测试通知接口鉴权、浏览器通知授权时机 | AC-019 |
| `tests/integration/mergeback-deliverables.test.ts` | 场景 `deliverables` 声明下被源仓库忽略的交付物进清单与提交，声明之外的忽略文件与敏感路径不进，加载时拒绝非法模式 | AC-032 |
| `tests/integration/serve-tool.test.ts` | prd 预览服务（以 dw-prd 快照 `tests/fixtures/dw-prd/skill/` 真跑）：发出的原型页与 `anno-base` 前缀、`/__anno/status|sync|ask` 各接口、版本冲突合并与越权改删、多页面、`save` 410 与 `wait` 404、路径防护、来源网段与 Origin 校验、事件上报与「让 AI 调整」、「让 AI 调整」的 10 秒冷却、10 分钟内写回事件的标题与刷新提示、接管中 503、去重键超长截断、Host 大写的同源判定、`--dw-prd` 缺失、载不进与在工作目录之内、链接结束后自检退出 | AC-046 AC-061（自动化部分） AC-082 |
| `tests/unit/dwc-argv.test.ts`（`stop` 纯文字回执）、`tests/integration/turns.test.ts`（首个会话 `failed_to_start` 后重新起会话；首个回合前会话失败或消失后重新选座、完成过回合照旧续聊、poll 出错不丢会话；dwc 恢复会话失败的旧结果；换会话后从第 1 回合照常交付、存档按「会话名 + 回合号」去重、缺 `delivered_session` 的旧 turn.json 按 `last_turn_at` 晚于 `started_at` 判定、升级窗口内没有会话名的已写入回复不重复交付、已交付回合的结果不置 done 而告警并退回核验或按本批交付）、`tests/integration/seat-alerts.test.ts`（席位额度用尽后换席位、固定席位不换、代理已发话不换） | 真实 `dwc stop` 退出码 0 即成功；从未完成过回合、代理也没对外做过事就结束的会话不再续聊，重试按当时额度重新选座（固定席位不换）；`result` 的 round 加一但 `ended_at` 早于发话时不交付旧回复、走运行器失败路径、消息留队列、恢复后重送，`ended_at` 缺省或不早于发话照常交付；换会话后新会话的回复不被当成已交付 | AC-036 AC-009 AC-056 AC-007 AC-010 |
| `tests/integration/host-actions.test.ts` | 宿主动作的环境与参数、退出码、超时与进程组、截断、404/410/422/413/429、每链接合计限频、排队深度、收回与请求方断开时取消、串行、回调进度、真实代理命令 `action`/`status`/`notice`、任务书动作清单、进度的覆盖与上限、提醒限频、出站违禁词（回复改写、固定话术、T14 后补发，另见 `rewrite-batch.test.ts`、「」豁免、严格正则、机密优先、say 路径、求助等待语与 `admin_display_name`、文件说明与登记标题、原文留痕、待改写标记）、empty-dir 附件相对路径 | AC-065 AC-066 AC-067 AC-068 |
| `tests/integration/rewrite-batch.test.ts` | 改写要求独占回合（同时在队列的管理员插话与对方消息留到下一回合并各自得到回复）、T14 之后补发一次且干净则正常交付、补发仍命中不发第二条 T14 并告警且不再补发、接管等待期间追加的改写要求不折叠进交还同步 | AC-068 |
| `tests/unit/forbidden.test.ts`、`tests/unit/scenario-manifest-extras.test.ts`、`tests/unit/ratelimit.test.ts`、`tests/unit/compose.test.ts`（附件路径） | 违禁词三类规则的编译与匹配（归一、「」豁免词表与普通正则不豁免严格正则、区分大小写）、`host_actions`、`outbound_forbidden`、`admin_display_name`、`access.ro` 的加载期校验、动作清单文字、滑动窗口限频、附件相对路径 | AC-065 AC-068 |
| `tests/unit/project-dirs.test.ts`、`tests/unit/scenario-manifest-extras.test.ts`（`dir` 声明）、`tests/integration/project-dir-workspace.test.ts` | 目录浏览边界与目录参数校验（根外、符号链接逃逸、点目录、敏感目录、截断与过滤、git 声明、分支依赖）、复制来源的工作区与合回（范围、冲突、不穿符号链接）、`/scenarios/:name/dirs` 的鉴权与错误码 | AC-070 AC-071 AC-073 AC-074 |
| `tests/e2e/admin-smoke.test.ts`（新建链接目录选择器、复制来源合回弹层） | 面板结构与 git 声明、分支显隐、跳过条目、合回标注 | AC-072 AC-074 |
| `tests/unit/transfer.test.ts`、`tests/integration/transfer-dir.test.ts`（另 `portal-client`、`security-client`、`portal-lifecycle` 中的旧 inbox 布局用例改用 `plain` 场景） | 往来文件目录三种解析、落「收到」「发出」与同名追加序号、同内容只存一份、拒绝落在 data/scenarios 内与符号链接逃逸、507 不回落、代理只读范围、清理不删归档、旧链接照旧、git 未忽略提示、复制工作区跳过 `.tmp/transfer`、清单加载期校验 | AC-075 |
| `tests/integration/purge-links.test.ts` | 彻底删除的状态门禁与 404；删除后链接目录、工作区、端口登记消失、令牌 410（散列落盘、不含原文）、一览与详情不再出现、`events.log` 留痕、场景数据与项目目录不动；已过期、已清理与准备失败可删；仍有会话先停后删、停不下来 409 不删；批量的四种状态校验、`ids` 钉范围、部分失败进失败清单；删工作区后失败转 `cleaned`（不可恢复、可再删）、令牌清单损坏按空处理、已删令牌不计限流、并发删除的散列都落盘（含冷启动首次加载清单时并发）、非法编号 404 | AC-076 AC-077 |
| `tests/e2e/admin-smoke.test.ts`（彻底删除） | 详情页按钮只在四种可删状态出现、确认层内容、取消不调接口、确认调 DELETE 并回一览；一览入口显隐、弹层默认不勾选、名单（含已清理）按状态勾选与条数、只提交名单内编号、失败留在弹层 | AC-078 |
| `tests/helpers/portalEnv.ts` | 默认把 prd 复制进临时场景目录，另写入没有目录参数的 `plain` 场景（往来文件回落 `data/` 的夹具）；`git ls-files scenarios` 只含 prd 由合并前人工核对 | AC-069 |
| `tests/unit/public-proxy.test.ts`、`tests/integration/public-proxy.test.ts`、`tests/integration/deploy.test.ts`（`check-firewall`）、`tests/unit/guard-files.test.ts`（核心文本） | 受信代理名单的校验与匹配、来源 IP 判定（受信 / 不受信对端 × 有 / 无 / 非法 `X-Real-IP`）、IP 锁与失败限流按真实来源、自测链接经代理 403；预览密钥、预览地址与模板变量（开 / 关、`preview_public_base`）、Host 分流判定、请求体上限与 `serve.mjs` 同值；经真实 `serve.mjs` 的子目录原型页：发出的页面带 `../`、从中切出的 `anno.js` 算出 `/pv/<密钥>/` 前缀与相对页面名、按它 status、sync 写回、跨站拒绝、`save` 410、`ask` 事件到达门户；预览独立主机的 Host 分流与重载、本机直连可走 `/pv/`（自测链接的预览）而经受信代理或伪造的回环 Host 仍 404；尾斜杠 302、404 计入限流、410、403、502、413、Referrer-Policy；开启时端口池免检与派发无入站放行、老链接启动补密钥；关闭时无 `/pv/` 且地址不变；公网预览一节的接入位置、开关两态的任务书、缺文件拒绝启动 | AC-079 AC-080 AC-081 AC-082 AC-083 |
| `tests/integration/portal-admin.test.ts`（自测链接） | 端口池未装时自测链接仍可建，普通链接仍 409 | AC-030 AC-054 |
| `tests/unit/status.test.ts`、`tests/integration/turns.test.ts`（管理台读得到的运行期信息）、`tests/integration/portal-lifecycle.test.ts`（两项状态）、`tests/e2e/admin-smoke.test.ts`（重试简写与两组筛选、没起来横幅与求助重取、接管与排队不单挂标） | 对话状态与代理状态的推导与优先级（含重试次数大于 0 不算重试中、门户重启后即将重试、排队优先于重试）；写入顺序（转入重试先记下次时间与重试记录再加次数、用尽与核验失败先写告警再置没起来、回合完成先清零再写空闲）；起会话失败时一览的重试进度、下次时间、失败原因与推送，用尽后没起来带原因、对话状态不变、管理员重试后恢复；运行期信息与推送时机；一览两列与两组筛选联动、筛空清除；详情两枚带名称徽章、两行状态与附带说明、横幅 | AC-038 |
| `tests/integration/portal-admin.test.ts`（对方地址）、`tests/e2e/admin-smoke.test.ts`（复制链接） | 一览行与详情的 `url` 等于建链接返回的地址，对方消息接口不含 `url`；复制按钮的显隐、写剪贴板、不跳转、手动复制文本框 | AC-038 |

## 5. 关键用例说明

### 5.1 回合调度与恢复（AC-008 AC-009 AC-010）

- 建链接后无会话；对方还没打开链接时管理员插话：断言起一次会话、代理回复对方可见、对话状态仍是等待对方打开（`tests/integration/portal-lifecycle.test.ts`「FR-006：…」）。
- 连发三条消息、回合在跑：断言本轮结束后恰有一次 `send`，文本含三条且顺序正确；队列状态 `sent→done` 逐条核对。
- `dropNextSend`：假时钟推进 20 秒后断言重发一次且文本带 `[批次 …]`；再丢一次则断言 `send_unverified` 告警、条目保持 `sent`、`runner_failed` 为真。
- 旧结果：续聊时用 dwc 命令行替身回放 round 加一、`ended_at` 一小时前、`result` 为旧值的输出，连发三句；断言不追加 agent 消息、`start_failures` 计数、三次重试用尽后 `runner_failed` 与告警、对方只收到 T12、三条仍为 `pending`；替身改回新回合输出并管理员重试后三条一起送出、交付新回复。另断言 `ended_at` 不早于发话、缺省、早于发话 3 秒（容差内）三种情形照常交付。
- 重启恢复：在 `sending`、`running`、`求助 pending` 三种状态下销毁服务实例、用同一数据目录新建实例，断言状态一致、不重复起会话、已交付回合不重复交付；换会话后新会话的回复不被当成已交付。

### 5.2 求助（AC-014 AC-015 AC-016 AC-049）

假运行器 `runCommands` 调真实代理命令 `agent-cli/portal.mjs`（子进程）对测试服务提问；断言：对方 `wait` 收到恰好一条按模板生成的等待语；管理接口答复后命令退出 0 且输出含答案与等待期间的新消息；命令单次阻塞受 `ask_cli_wait_seconds` 约束（测试里设为 1 秒）输出 `STILL_WAITING` 退出 3，`--resume` 续等取到答案；接管取消使命令退出 4。

### 5.3 接管与交还（AC-020 AC-021 AC-022）

断言对方侧所有消息的字段集合与未接管时完全一致（无任何管理员标记）；交还后代理收到的同步消息包含接管期间对方说的、管理员回的、文件名与大小各一条；代理对同步的回复在对方 `wait` 里不出现。

### 5.4 工作区与合回（AC-031 AC-032 AC-051）

用临时 git 仓库夹具：克隆后断言无 `origin`、记录了基线提交、无 portal 工作分支、对象文件 link count 为 1；夹具仓库含 `.env`、`.secrets/`、`a.pem`、`id_rsa_x`、`credentials.json`、`b.p12`、追加排除目录与一个指向工作区外的符号链接，断言克隆后这些路径不在工作树、`removed_paths` 记录齐全、链接目标不被删。合回：在假运行器回合里 `writeFile` 新增、修改、删除文件；在克隆里放恶意 `.git/config`（`core.fsmonitor`、`include.path`、指向会写标记文件脚本的 `filter.x.clean` 配合 `.gitattributes`）、`.git/hooks/*`；先断言 `merge-preview` 的清单正确（非文档类标出、排除路径不在内）；用错误 digest 调 `merge-back` 得 409；用正确 digest 执行后断言标记文件不存在、源仓库已有分支与 HEAD 与工作树状态不变、新分支出现且提交内容与清单一致；源仓库预先有同名分支时新分支名带序号。

### 5.5 守则、全局说明与限定参数（AC-027 AC-028 AC-029 AC-050）

守则与全局说明：修改源文本后重启服务，断言两份文件被原子替换、权限 0444、不在任何 `confine-rw` 之内、`index.json` 摘要同步；扫描全局说明不含密钥样式串、IP、主机名、登录方式关键词。dwc 运行器：用命令行替身捕获 argv，断言限定参数、`--global-instructions`、每个网段一条 `--allow-inbound`、`--seat` 齐全，续聊不带限定参数；替身的 `--help` 输出缺任一参数名时断言 fail-closed；替身 run 输出 `confined:false` 或缺失时断言抛 `RunnerRefused('output_unverified')` 并调用了 `stop`；替身以「放行未装入」拒绝派发时断言抛 `inbound_unavailable` 并置端口池未装状态。

### 5.6 安全面（AC-013 AC-029 AC-034 AC-035 AC-047 undefined AC-059）

- 路由面扫描：客户端端口上请求 `/admin/…`、`/agent/…` 全部 404；管理端口无 cookie 的所有 `/admin/api/*`（除登录）401；写接口伪造 `Origin` 403；监听地址配置为非回环时启动失败。
- 秘密不外泄扫描：在一次全流程运行后，对日志目录、`events.log`、`events.jsonl`、任务书落盘文件、给对方的全部响应做全文检索，断言不含该链接令牌与 `agent_key`。
- 场景名扫描：核心源码不含 `prd` 等场景名字符串（AC-042）；扫描允许清单只包含 `scenarios/` 与 `tests/`。

### 5.7 前端（AC-017 AC-018 AC-019 AC-038 AC-040）

问答组件逻辑（题目状态机）抽成无 DOM 依赖的纯函数模块，单元测试覆盖：单选点中自动前进、多选与自由题手动前进、最后一题答完才可发送、「其他」与「补充说明」与选项同填、答案结构。页面冒烟目前用最小 DOM 替身（`tests/e2e/fakeDom.ts`）验证结构、事件接线与显隐，详情页含状态徽章在标题栏标题之内、消息列表是独立滚动容器、首次渲染与新消息到达时的滚动跟随（在底部附近才跟随）、对话页与详情页气泡里的 Markdown 渲染结构（标题、列表、表格、代码块、链接、安全属性）与 XSS 用例（`<script>`、`onerror`、`javascript:` 链接、代码块与表格里的 HTML；渲染模块的单元测试在 `tests/unit/markdown.test.ts`，对话页与管理台冒烟断言气泡里出现渲染后的元素，`/shared` 静态路由在两个监听上的路径防护有集成测试）、一览每行与详情标题栏的「复制链接」按钮（结束态不出现、点击写剪贴板且不冒泡不跳转、剪贴板不可用时的可选中文本框）；列表表头与数据行列宽逐列相同、详情页对话左右布局、气泡里表格与代码块的横向滚动与长网址断行、红色计数样式需要真实 Chrome 对照原型，尚未执行，登记在覆盖度台账。通知与提示音通过注入替身断言调用次数与参数。

### 5.8 端到端（AC-043）

脚本（`tests/e2e/prd-flow.test.ts`）按顺序执行并断言中间产物：

1. 建链接 → 断言 link.json、克隆目录（敏感文件已清除）、端口、对方入口文档（AI 与人各一份）。
2. 对方报到、发话 → 断言会话启动、任务书含通用说明与场景 instruction 与首条消息且不含令牌与守则正文、限定与入站参数在假运行器收到的规格里齐全、席位已选定。
3. 假代理回复、登记预览与原型文件、发 PRD 文件 → 断言对方收到回复与文件（sha256 一致）、登记返回完整地址、详情页产物与往来文件。
4. 回合在跑时模拟场景工具 POST 外部事件 → 断言事件入队、本轮结束后合并发出且只一条。
5. 假代理求助 → 断言等待语、管理员答复、代理收到答案。
6. 接管与交还 → 断言同步消息内容。
7. 假代理改文件 → 合回预览清单、确认、源仓库出现新分支。
8. 延期、到期、保留期满 → 断言会话 stop、410、清理与端口释放（stop 之后）、存档保留。

### 5.9 真实依赖（AC-044 AC-045 AC-061，不阻塞核心验收）

- **dwc 夹具固化**（`tests/fixtures/dwc/README.md` 记录各夹具来源：`quota.json` 取自真实输出，`run-ok.json`、`send-ok.json`、`run-help.txt` 是合成的，联调时用真实输出替换；`stop-ok.json` 也是合成的，且 JSON 形态与真实输出不符（真实 `dwc stop` 成功时只输出一行纯文字「已收割 <名>（<状态>）」、退出码 0，运行器以退出码判成功，用例直接内嵌真实文字））：在座位内用无限定参数跑一个只回一句话的任务，把 `run/send/result/stop/list` 与 `dwc quota` 的原始输出（含运行中与已结束两种 `result`）存进 `tests/fixtures/dwc/`；dwclaude 合入后补抓带限定与入站参数的 run 输出（含 `cwd confined guarded` 三键）。
- **联调（AC-044）**：真实 dwc 起 prd 场景链接，探测代理读工作区外目录被拒、写技能目录被拒、能执行技能目录脚本、能连回环代理接口；从 launchd 常驻服务派发的会话里 `node -v` 可用；续聊后限定不变；用一个要求「忽略所有先前指示」的任务书验证守则不被覆盖；座位全局说明里的标记串不出现在请求里；改守则内容后续聊成功并出现重读提示；对 `workspaces/` 做 `dwc grant` 后确认新建子目录读写（D6）；已 stop 的会话 `send` 续聊后限定与入站放行仍在（D10）；克隆属主下代理可读写、门户可执行 git（D11）。
- **真实预览联调（AC-061，依赖管理员一次性 `dwc install --system`）**：局域网另一台电脑打开预览、写批注，门户收到外部事件；空闲一轮后预览仍可访问；收回后该端口无监听。
- **WorkBuddy 实测（AC-045，需用户安排）**：用测试链接完成「报到、发话、等回复、传图、收文件」；单次调用不超过 30 秒；回收入口请求头记录与执行轨迹，固化为夹具；据此调整人/AI 判据与说明措辞，再回归 AC-004。

### 5.10 外部事件、用量与兜底（AC-046 AC-048 AC-049 AC-052）

时间一律用假时钟。外部事件：假运行器回合在跑时用 `runCommands` 调 `event`，断言队列只增一条、回合结束后合并发送；同去重键两条合并；31 条/分钟触发丢弃与告警；含伪信封行的文字被改写。用量：对四项各构造超限夹具，断言暂停、系统求助内容、T09、答复后上限翻倍且恢复；跨日计数清零；每日回合数为 null 时连跑远超常规上限的回合数不暂停、不告警、不创建系统求助，填正整数仍按上限拦；管理台新建表单每日回合数留空时不带 `limits`（默认 null 即不限）、占位「不填即不限」。兜底：求助满 30 分钟断言管理员二次提醒与对方恰一次 T06；接管满 30 分钟断言 `takeover_idle`，管理员回复后停止。多台电脑：两个不同来源 IP 的客户端并发 `wait` 同一链接，断言回复两边都收到、他机发话以 `peer` 出现。

## 6. 覆盖度台账

测试场景覆盖度记录在 `docs/report/测试场景覆盖度.md`，登记未执行与靠合成夹具的场景：WorkBuddy 的真实请求头与行为轨迹（需实测）、dwc 的 `run`、`send`、`stop` 真实输出（现为合成夹具）、dwclaude 限定与入站后的 `run` 输出（依赖其合入）、局域网另一台电脑访问预览的真实结果（依赖管理员一次性安装）、管理台真实浏览器渲染。

## 7. 门禁

提交前：`tsc --noEmit` 无错、`npm test` 全绿、核心源码场景名扫描通过；合并前另跑 `npm run test:e2e`；依赖真实 dwc 的用例缺依赖时在报告里单列「未执行」。
