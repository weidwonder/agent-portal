# agent-portal

**简体中文** | [English](README.en.md)

**把你机器上的 Claude 能力，用一条链接分享给同事和朋友。** 对方在自己电脑的 AI 客户端（WorkBuddy 等）里打开链接，就能和你本机一个受限运行的 Claude Code 专职代理对话，把一件事做完：和产品经理一起写 PRD、出原型，给客户答疑，带着测试同事走一遍测试流程……做什么事由「场景」决定，换个场景就是另一个助手。

![Node](https://img.shields.io/badge/node-%E2%89%A522-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)
![Version](https://img.shields.io/badge/version-0.1.0-orange)
![Platform](https://img.shields.io/badge/platform-macOS-lightgrey?logo=apple)
![Tests](https://img.shields.io/badge/tests-569%20%2B%2059%20e2e-brightgreen)
![License](https://img.shields.io/badge/license-PolyForm%20Noncommercial-blue)

- **对方什么都不用装**：链接本身就是「技能」，对方的 AI 读完链接里的说明就知道怎么报到、发话、等回复、收文件。
- **一个场景一个目录**：场景只是 `scenarios/<名>/` 下的几份说明和工具，核心代码不认识任何场景；写一份说明就多一种助手。
- **代理碰不到项目以外的东西**：每条链接一份独立的项目克隆，代理会话经 dwc 目录限定启动，外加一段场景改不掉的安全守则。
- **你始终是最后一道关**：代理拿不准就进你的求助收件箱；你可以随时接管对话、插话、交还；成果只有你确认后才合回源仓库的新分支。

## 它是怎么工作的

```mermaid
sequenceDiagram
    participant PM as 对方（WorkBuddy）
    participant P as agent-portal（你的 Mac）
    participant A as 专职代理（dwc 限定会话）
    participant You as 你（管理台）
    You->>P: 新建链接（场景 + 项目 + 分支 + 有效期）
    P->>P: 克隆项目到独立工作区
    PM->>P: 打开链接，按说明报到、发话
    P->>A: 起会话，注入安全守则 + 场景说明
    A-->>P: 回复 / 发文件 / 登记原型
    P-->>PM: 转交回复，原型局域网链接
    PM->>P: 在原型页面上写批注
    P->>A: 批注事件，代理按批注改稿
    A->>You: 拿不准的事进求助收件箱
    You->>P: 收回链接，确认合回
    P->>P: 成果提交到源仓库新分支 portal/<链接>
```

管理台与对话页的样子见定稿原型：[docs/prototype/agent-portal-原型.html](docs/prototype/agent-portal-原型.html)（下载后用浏览器打开）。

## 场景

仓库目前自带一个场景 `prd`，其他用途（客服答疑、远程带测、资料整理……）按下文「写一个新场景」各写一个目录即可。

### 自带：PRD 与原型对话

`scenarios/prd` 让产品经理和代理用业务话对话：代理先读项目现状，分批提问（每题带选项与推荐），写出 PRD，做出可点击的 HTML 原型。对方直接在原型页面上点选元素写批注，代理收到后自动改稿；定稿后 PRD 与原型落进克隆的 `docs/spec/`，由你合回。

一次真实端测的节奏（座位 2nd，项目 DemoProject）：第一轮约 20 秒给出现状与第一批问题，约 70 秒出 PRD 草稿与原型，页面批注约 20 秒后触发代理改稿。

## 前置条件

- macOS，Node 22 以上（`node -v`）。常驻靠 launchd，系统通知靠 `osascript`；装了 terminal-notifier（`brew install terminal-notifier`）时改用它，点通知直接打开管理台对应页面。
- 已安装 dwclaude 的 `dwc`，当前用户能执行 `dwc sub run --help`；代理会话只经 dwc 启动。
- 要让对方打开原型，需要按 [deploy/README.md](deploy/README.md) 用 dwc 的 pf 锚点放行预览端口池（开启 `preview_proxy`、预览经门户转发时不需要）。

## 快速上手

在仓库根执行（bash/zsh）：

```sh
npm ci                                   # 没有构建步骤，入口由 tsx 直接加载 TypeScript
cp config.example.json config.json       # 填 public_base、projects、skills_dir、runner.dwc.seats
printf '%s\n' '<口令，至少 8 个字符>' | npm run -s cli -- init-admin --config config.json
npm run -s cli -- check-config --config config.json
npm start                                # 前台试跑；常驻部署见 deploy/README.md
```

浏览器打开 `http://127.0.0.1:7301/admin/` 登录管理台，点「新建链接」，把生成的链接发给对方。对方的 AI 客户端读到链接内容就会开始工作；没有 AI 客户端时，对方也可以在浏览器里直接打开链接对话。

## 配置要点

`config.json` 的完整样例见 [config.example.json](config.example.json)，下面是必须按本机填写的几项：

| 键 | 说明 | 样例默认值 |
|---|---|---|
| `public_base` | 发给对方的链接前缀（局域网或 EasyTier 地址；经反向代理时是代理的 https 地址） | `http://192.168.50.20:7300` |
| `listen.client` / `admin` / `agent` | 对外客户端口；管理与代理接口必须是回环地址，否则拒绝启动 | `0.0.0.0:7300` / `127.0.0.1:7301` / `127.0.0.1:7302` |
| `preview_ports` | 原型预览端口池，每条链接分一个 | `7310`–`7349` |
| `inbound.cidrs` | 允许访问预览与写回批注的网段 | `192.168.0.0/16`、`10.20.0.0/24` |
| `trusted_proxies` | 客户端口前的受信反向代理地址（IP 或 CIDR）；来自它们的请求按 `X-Real-IP` 认来源 | `[]` |
| `preview_proxy` | 预览改由客户端口 `/pv/<预览密钥>/` 转发（经公网反向代理部署时打开；需重启） | `false` |
| `preview_public_base` | 预览的独立主机（如 `https://pv.example.com`）：开启 `preview_proxy` 时预览地址用它，`/pv/` 只接受这个主机（本机直连例外，见 `deploy/README.md`）、`/l/` 不接受；空串即同 `public_base` | `""` |
| `projects` | 旧场景（`type: project` 参数）可以建链接的项目（名字 → git 仓库路径）；新场景用 `type: dir` 参数在 `scenario.json` 里声明 `roots` 与 `git` | `{"Example": {"path": "/path/to/git/repo"}}` |
| `skills_dir` | 交给代理只读使用的技能目录 | `/path/to/skills` |
| `runner.dwc.seats` | 可派发代理会话的 dwc 座位；多个座位时按额度挑选 | `["seatA", "2nd"]` |
| `link_limits` | 每条链接的每日回合、磁盘、单文件、往来文件上限 | 不限回合（`daily_turns` 不填或 `null` 即不限）/ `2048` MB / `50` MB / `500` MB |
| `sensitive_patterns` | 克隆时清掉、合回时排除的敏感文件模式 | `.env*`、`*.pem`、`.ssh/` 等 |

管理口令只以 scrypt 哈希存进 `admin.password_hash`，日常修改走管理台「设置 → 管理口令」，立即生效。

## 写一个新场景

核心不含任何场景名。新场景放在 `scenarios/<名>/`，目录内自带全部内容。仓库只带 `scenarios/prd/`，`scenarios/` 下的其他目录默认被 `.gitignore` 忽略、只在本机（场景自己的配置与凭据放在场景目录里也随之不入仓库）：

| 文件 | 作用 |
|---|---|
| `scenario.json` | 标题、卡片文案、建链接参数（如项目、分支）、工作区方式、只读目录、托管服务（如预览）、交付物路径 `deliverables`、往来文件目录 `transfer_dir`、合回提示 |
| `instruction.md` | 给代理的工作说明，可用 `{repo}`、`{preview_dir}`、`{agent_cli}`、`{params.<key>}` 等模板变量；未知变量建链接时直接报错 |
| `client.md` | 追加给对方 AI 的说明（语气、注意事项） |
| `tools/` | 场景工具，代理只读可执行 |

`scenario.json` 声明了 `hosted_service`（如预览服务）时，门户以参数数组启动它并管理起停；该命令以退出码 3 退出表示链接已结束、以 4 退出表示拒绝启动，门户都不会重启它。

往来文件（对方上传的、代理发出的）默认存在场景所选项目目录的 `.tmp/transfer/<日期>-<备注名>-<链接编号>/` 下，分「收到」「发出」两个子目录，同名不覆盖；场景可用 `transfer_dir` 指定别处（如 `"{param:project}"`、`"~/shared"` 或固定绝对路径），没有目录参数且没声明时仍存门户 `data/`。该目录不能落在门户 `data/` 与 `scenarios/` 内；是 git 仓库而 `.gitignore` 没忽略 `.tmp/` 时，建链接完成页会提示你自己加上，门户不改 `.gitignore`。链接到期清理工作区不会删这些文件。

`scenario.json` 还能声明几项与具体场景无关的通用能力：

- **宿主动作** `host_actions`：一组固定命令（参数数组、不经 shell），由门户以宿主身份替代理执行，代理只能按名字调用，看不到动作用到的凭据；同一链接串行、每分钟限频、超时杀进程、输出截断，输入与结果留痕。任务书里会自动列出动作清单，代理用 `{agent_cli} action <名> --input <JSON 文件>` 调用。跨链接共享的数据放模板变量 `{scenario_data}` 指向的目录，代理看不到它。
- **进度面板**：代理或动作用 `status` 上报几行文字，管理台详情页顶部显示，一览多一列显示第一行。
- **提醒**：`notice` 给管理员发一条不需要答复的提醒（写 `events.log`、推管理台与系统通知）。
- **出站违禁词** `outbound_forbidden`：指向一份规则文件（词表、正则、严格正则），代理的回复、求助等待语、文件说明与产物标题命中时不发给对方，先要求改写，回复改写后仍命中才发固定话术，随后再让代理换说法补发一次，补发仍命中则不再发话、告警请管理员人工处理；`admin_display_name` 可替换求助等待语里的管理员称呼。

代理在会话里用 `{agent_cli}` 调门户，命令有 `ask`（向管理员求助，阻塞等答复）、`say`、`send-file`、`register`（登记原型等产物）、`event`、`action`、`status`、`notice`、`whoami`。目录契约与全部模板变量见 [核心 eng-spec](docs/spec/2026-11-28-agent-portal-core-eng-spec.md)。

## 安全边界

- 使用链接的人一律按外部用户对待。每个代理会话都注入 [core-text/guard.md](core-text/guard.md) 的安全守则，场景不能覆盖或关闭。
- 代理只在本链接的工作区里读写；硬隔离靠 dwc 的目录限定，提示词只是第一道防线。
- 管理接口只认回环地址的 `Host`；客户端口前可以放反向代理，但必须把代理地址配进 `trusted_proxies`、代理用覆盖方式写 `X-Real-IP`，否则 IP 锁与来源限流都按代理地址计（见 [deploy/README.md](deploy/README.md)）。
- 合回在门户自己的临时仓库里完成，不在代理可写的克隆里跑 git；敏感文件与追加排除的目录不会进入提交。

## 开发

```sh
npm run typecheck   # tsc --noEmit
npm test            # 单元 + 集成（假运行器，不连真实 dwc）
npm run test:e2e    # 管理台冒烟与 PRD 全流程
npm run test:real   # 连真实 dwc 的用例，需要本机已配置座位
```

设计拍板在 [docs/设计要点.md](docs/设计要点.md)，取舍记录在 [docs/decisions/](docs/decisions/)，变更见 [CHANGELOG.md](CHANGELOG.md)，部署与日常运维见 [deploy/README.md](deploy/README.md)。

## 许可证

[PolyForm Noncommercial 1.0.0](LICENSE)：个人学习、研究、爱好与非营利组织可免费使用、修改和分发；**任何商业用途都需要另行购买商业授权**，请在 GitHub 上联系仓库所有者。
