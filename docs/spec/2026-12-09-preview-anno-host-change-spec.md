---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-09'
authority_refs:
  - 'prd 预览服务改用 dw-prd 批注协议与预览独立主机这组变更的设计取舍与理由（需求与验收的家在 core-eng-spec FR-063、FR-064）'
---

# 变更说明 — prd 预览的批注写回协议与预览独立主机

- **Owner**：solo；拍板人 weidwonder（2026-12-09 任务书同意修协议漂移与独立主机）
- **写作进度**：Done
- **Triage**：第 2 问为是（预览与对话页分到不同主机、按 `Host` 分流；宿主进程载入技能目录里的代码）→ 走完整流程；改动跨 agent-portal 与 dw-system 两仓（dw-system 的部分见该仓 `docs/spec/2026-12-09-原型批注接口前缀-lean-change-spec.md`），Overview 按 `步骤-1-7` 跳过，需求与设计并入现行规格：core-eng-spec 的 §1 既有系统清单、§1.1（FR-063、FR-064，FR-061 加注）、§2.5、§3.1、§3.1.1、§3.2、§4.5、§4.13、§4.18、§8.1、§8.2、§11（AC-080 改写，新增 AC-082、AC-083）、附录 D。第 1、3、4 问为否。

## 改什么（现状 → 期望）

现状：dw-prd 4.1.0 起页面批注层改走根路径 `/__anno/*`，`serve.mjs` 只实现旧的整页写回（`save`），prd 预览的批注内网直连、经公网都写不回；预览与对话页同在一个主机下。
期望：内网直连 `http://<ip>:<预览端口>/页面`、公网 `https://<预览主机>/pv/<密钥>/子目录/页面.html` 与 dw-prd 自带的 `preview.mjs serve` 三处都能写回；预览可配独立主机，与对话页隔开。

需求与验收的权威文本在 core-eng-spec 的 FR-063、FR-064 与 AC-082、AC-083，部署要点在 `deploy/README.md`。设计取舍：

- **合并与写盘调用 dw-prd 的 `preview.mjs`，不另写一份**：批注合并（按 `uid`、删除记录、署名与标记、锚点定位、写前后置校验、跨进程文件锁）是 dw-prd 的权威实现，照抄一份就会再次漂移。`serve.mjs` 只 import 它被 import 时不执行命令的导出（`renderServedPage`、`writeAnnotations`、`isPrototype`、`layoutHash`、`contentHash`），自己仍负责监听、来源网段、同源、路径防护、事件上报与自检退出——这与被否决的「薄封装 `preview.mjs` 的服务」不同，后者只听回环、不能多页面、没有门户事件。只用 dw-prd 4.1.0 就有的导出，新 `serve.mjs` 配 4.1.0 的 dw-prd 也能用。
- **`preview.mjs` 的位置经 `--dw-prd` 显式传入**（prd 场景取 `{skills_dir}/dw-prd/scripts/preview.mjs`），与代理用的是同一份技能；载不进按拒绝启动处理，不退回旧协议。`{skills_dir}` 对代理只读，宿主进程载入它不给代理新增写入面；真实路径落在工作目录之内时也拒绝启动，作为配置失误的兜底。
- **写盘在代理可写的目录里，原子写要防符号链接**：宿主进程经 `writeAnnotations` 在预览目录里写临时文件再改名；4.1.0 的临时文件名可预测且跟随符号链接，代理可抢先放链接把内容写到目录外（旧 `serve.mjs` 自带的原子写同样如此）。dw-system `feat/anno-base` 改为随机名加独占新建，所以上线须先合 dw-system。
- **接口前缀由服务注入 `<meta name="anno-base">`**：页面不知道自己挂在什么前缀下，服务知道页面在预览根下的深度。值只认 `./` 与若干个 `../`，页面据此相对自身路径算出预览根；读不到退回 `/`，所以新框架配旧服务、配 dw-prd 自带服务都与改动前一致。`serve.mjs` 自己也注入（已有就替换），不依赖 dw-prd 版本。
- **没有作者权限**：dw-prd 给回环来源「可改删所有人的批注」；经门户转发时所有请求都来自 127.0.0.1，按来源判就等于把作者权限发给了公网上的每个人，所以 `writeAnnotations` 的 `local` 恒为否，`status` 的 `canEditAll` 恒为假。改删按浏览器编号归属，而浏览器编号随页面数据下发，这只防误操作、不是安全边界——能打开预览的人本来就是被授权批注的人。管理员要改删别人的批注，在工作区里用技能命令。
- **「让 AI 调整」立即上报外部事件，`wait` 不支持**：门户本来就用外部事件唤起代理，不需要 dw-prd 的长轮询等待命令；与写回事件共用去重键，门户把同一页的两种事件合并成一条，返回的 `merged` 正好对应页面的「已在排队」。上报成功才取消去抖中的写回事件，失败时写回通知不丢；点过之后 10 分钟内该页的写回事件用「让 AI 调整」标题、写明「对方此前点过」并带「处理完告诉对方刷新」，免得排队时被后到的写回事件覆盖掉这个意图，又不冒称对方又点了一次；同一页 10 秒内再点直接回「已在排队」，不占门户每链接每分钟 30 条的事件限额；门户回 `queued: false`（管理员接管中）时回 503，页面提示通知失败，不做虚假承诺。事件文字不带对方提交的任何内容。prd 任务书的冲突节相应写明：「让 AI 调整」由门户转达，不用技能里的 `--ask-ai` 与 `wait`，被唤起后与平时处理批注一样改稿并回复（改动范围待拍板，见 `docs/TODO.md`）。
- **删除 `save`，回 410**：dw-prd 4.1.0 起所有经服务发出的原型页都会被换上当前框架，不再有页面发 `save`；与 dw-prd 的 `preview.mjs` 同样回 410 `protocol_replaced`，只有内嵌旧框架、缺分区标记的原型页受影响（§8.1）。
- **Referer 不再转给预览服务**：它原本只用来定位整页写回的目标页，新协议用 `page` 参数；不转也就不必再做前缀改写。`/pv/` 仍带 `Referrer-Policy: same-origin`，因为预览地址含密钥。
- **预览独立主机用 `preview_public_base`，Host 分流在令牌与密钥解析之前**：配了不同主机才分流，没配时行为不变；不符直接 404、不计失败次数，免得把门户主机上的正常 `/l/` 请求算进限流。随重载生效：它只影响新发出的地址与每个请求的判定，不像 `preview_proxy` 那样决定路由表与托管服务参数。

## 残余风险

- 各链接的预览之间仍同源（都在预览主机下），浏览器存储在链接之间共享；对话页与预览已隔开。根治要每链接一个子域，见 `docs/TODO.md`。
- 上线前 dw-system 未合入时：经 `/pv/` 的写回不通，且原子写的符号链接风险仍在（见上）。
- 配了独立主机时，自测链接的预览经 `http://127.0.0.1:<客户端口>/pv/…` 直连也会因 Host 不是预览主机而 404，见 `docs/TODO.md`（待拍板）。
- 真实 nginx 两段 server、公网 HTTPS 与浏览器里的页面行为未自动化；anno.js 的前缀计算由从发出页面切出的那段代码真跑验证，整页在浏览器里的交互未跑。

## 过稿记录

- 2026-12-09｜拍板人在任务书里同意修协议漂移、加独立主机，`save` 去留与 ask/wait 的处理交由实现方判断；本页与 FR-063、FR-064 未另行过目｜拍板人 weidwonder｜实验分支，不合并；合并前请他过目（尚未过稿）。

- 2026-12-09｜评审门：agent-portal 对象面 P + G，轴集合 {A 规范, B 忠实, C 残留, D 文档, E agent 架构}，范围 `80c05d7..HEAD`（80c05d7 及之前已过门）；dw-system 对象面 P + K，轴 {A, B, C, D}，范围 `main...feat/anno-base`。首轮无 P0；P1 共 6 条：宿主进程经 dw-prd 原子写在代理可写目录里写可预测且跟随符号链接的临时文件（在 dw-system 改为随机名加独占新建，并拒绝工作目录内的 `--dw-prd`）、任务书没覆盖技能里「让 AI 调整」与 `wait` 的做法、§2.6 `{preview_url}` 未跟上、部署说明缺 dw-prd 版本前提、dw-system lean spec 缺模板节且过稿记录不实、12-04 eng-spec 的 `page` 定义，均已改；复核轮五组均无 P0/P1，复核提出的 P2 已改（写回事件不冒称再次点击、接管中冷却、文档措辞与行号），dw-system CHANGELOG 未发布下的空小节按 §10.1 保留。

## 兼容取舍

见 core-eng-spec §8.1：`save` 改 410（不兼容，无生产者）；`preview_public_base` 缺省空串，没配时无变化。

## 替换清单

见 core-eng-spec §8.2（`serve.mjs` 的整页写回与原子写、`previewReferer`、旧夹具 `proto.html` 与 `sequence.json` 已删除）。

## 验收

见 core-eng-spec AC-082、AC-083；测试：`tests/integration/serve-tool.test.ts`、`tests/integration/public-proxy.test.ts`、`tests/unit/public-proxy.test.ts`、`tests/integration/hosted-preview.test.ts`；dw-prd 快照在 `tests/fixtures/dw-prd/skill/`（来源见 `engineering-context/dependencies/dw-system.md`）。
