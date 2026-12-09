# 部署说明

门户是宿主上的一个常驻 Node 进程（Node 22），由 launchd 在用户登录会话里拉起，三个监听：客户端（对外）、管理（回环）、代理（回环）。

## 前置

- 宿主已装 Node 22（`node -v`），已装 dwc 且当前用户能执行 `dwc sub run --help`。
- 在仓库根执行一次 `npm ci`（运行入口由 tsx 加载 TypeScript，没有构建步骤）。
- 复制 `config.example.json` 为 `config.json` 并按本机填写：`public_base`（发给对方的链接前缀：直连时是局域网或 EasyTier 地址，经反向代理时是代理的 https 地址，见下文）、`projects`、`skills_dir`、`runner.dwc.seats`、`preview_ports`、`inbound.cidrs`。`admin` 与 `agent` 监听必须是回环地址，否则拒绝启动。

## 管理员口令

```sh
printf '%s\n' '<口令，至少 8 个字符>' | npm run -s cli -- init-admin --config config.json
```

口令只以 scrypt 哈希写进 `admin.password_hash`，明文不落盘。要改口令，优先用管理台「设置 → 管理口令」（立即生效，其他登录会话失效，同时写回配置文件）；用 `init-admin` 直接改文件后必须重启进程才生效（`SIGHUP` 重载会保留旧哈希，并在输出里列出 `admin.password_hash` 被忽略）。

## 访问方式与部署限制

- 管理台只能用 `http://127.0.0.1:<端口>/admin/` 或 `http://localhost:<端口>/admin/` 访问：管理接口对所有请求校验 `Host`，用机器名或局域网地址打开会收到 403。
- 对方的电脑可以直接连客户端口，也可以经反向代理连（下一节）。经代理而没配 `trusted_proxies` 时，所有外部请求都显示成代理的地址，IP 锁、新 IP 提醒与来源限流全部失效。
- 自测链接只给本机直连：请求带 `X-Real-IP`、`X-Forwarded-For` 或 `Forwarded` 即 403。
- 以「不同电脑」为单位区分客户端：同一台电脑上的多个 AI 窗口来源 IP 相同，互相看不到对方的发话。

## 经反向代理对外（例如公网 HTTPS）

门户侧配置，改完重启（`preview_proxy` 需重启才生效，`trusted_proxies` 与 `preview_public_base` 重载即可）：

| 键 | 填什么 |
|---|---|
| `public_base` | 代理对外的 https 地址，例如 `https://portal.example.com`（不带路径；发给对方的链接与预览地址都以它开头） |
| `trusted_proxies` | 代理连到门户时的来源地址（IP 或 CIDR），例如 `["10.14.0.1"]`。只有来自这些地址的请求才读 `X-Real-IP`，其余一律按 TCP 对端认来源。只写代理本身的地址：写成网段（尤其 `0.0.0.0/0`）时，网段里任何一台机器都能伪造 `X-Real-IP` 绕过 IP 锁与来源限流 |
| `preview_proxy` | `true`：预览改走 `<预览基址>/pv/<预览密钥>/`，由门户转发到本机预览端口；预览服务只放行回环，端口池与下一节的防火墙放行不再需要；代理的任务书多一节「公网预览」说明（地址只用 register 返回值、页面里一律相对路径、地址含密钥只发给当前对方） |
| `preview_public_base` | 预览的独立主机，例如 `https://pv.example.com`（不带路径）；不填或空串时预览基址就是 `public_base`。填了且主机与 `public_base` 不同时，门户按 `Host` 分流：`/pv/` 只接受预览主机，`/l/` 不接受预览主机，不符各回 404；例外是本机直连（`http://127.0.0.1:<客户端口>/pv/…`，Host 为回环名、TCP 对端是本机且不带转发头），管理员在本机打开自测链接的预览用它，经 nginx 转发来的回环 Host 不算。这样对话页（含令牌）与预览页不同源，预览页里的脚本读不到对话页的存储与地址。各链接的预览之间仍同源（都在预览主机下），浏览器存储在链接之间共享：不要在同一个浏览器档案里打开多条链接的预览（`docs/TODO.md`） |

代理侧（以 nginx 为例）的要点：

- **两个主机各一段 server**（配了 `preview_public_base` 时）：门户主机（如 `portal.example.com`）只转 `location /l/`，预览主机（如 `pv.example.com`）只转 `location /pv/`，其余路径直接 404；两段都转到同一个客户端口（如 `http://<门户地址>:7300`），各自配好证书。没配 `preview_public_base` 时用一段 server 同时转 `/l/` 与 `/pv/`。管理（7301）与代理接口（7302）只在门户本机回环，MUST NOT 经代理暴露。
- **`Host` 原样转发**：`proxy_set_header Host $host;`——门户按它分流 `/l/` 与 `/pv/`，预览服务按它与 `Origin` 核对同源写回。写成门户内网地址时：配了独立主机且按下条覆盖写 `X-Real-IP` 时 `/pv/` 全部 404（Host 写成回环名、又不带任何转发头时会被当成本机直连放行，两条 MUST 都要守），没配则预览能看、写回被当成跨站拒绝（403）。`$host` 不带端口，对外不是 443（或 80）时改用 `$http_host`。
- **覆盖写 `X-Real-IP`**：`proxy_set_header X-Real-IP $remote_addr;`，`X-Forwarded-For` 同样用 `$remote_addr` 覆盖，不用 `$proxy_add_x_forwarded_for`（它会保留客户端自带的值）；门户只读 `X-Real-IP`，它不是单个合法 IP 时按代理地址记来源。另设 `X-Forwarded-Proto https`。
- **超时与缓冲**：`proxy_read_timeout` 不少于 60s（长轮询单次 25 秒，求助命令等得更久）；`proxy_buffering off;`、`proxy_request_buffering off;`。
- **请求体上限**：`client_max_body_size` 不小于单文件上限 `link_limits.file_mb`（默认 50 MB）与预览写回上限 32 MiB 中的大者，例如 `60m`。
- **日志给令牌打码**：访问日志不记原始 URI 与 `Referer`，把 `/l/<令牌>`、`/pv/<预览密钥>` 换成占位：

  ```nginx
  map $request_uri $portal_uri {
    ~^/l/[^/?]+(?<rest>.*)$  /l/<token>$rest;
    ~^/pv/[^/?]+(?<rest>.*)$ /pv/<key>$rest;
    default                  $request_uri;
  }
  log_format portal '$remote_addr [$time_local] "$request_method $portal_uri" $status $body_bytes_sent';
  ```
- **`Referrer-Policy`**：`/l/` 加 `add_header Referrer-Policy no-referrer always;`（门户开启 `preview_proxy` 时自己也会加）；`/pv/` 由门户设 `same-origin`，nginx 不必另加。
- **预览写回**：原型页按页面里的 `anno-base` 找批注接口（`/pv/<密钥>/__anno/…`），只要 `/pv/` 整段原样转发就能写回，不需要为 `__anno` 单独配 location。前提是 `skills_dir` 下的 dw-prd 已带 `anno-base` 支持（dw-system `feat/anno-base` 合入之后）；还是 4.1.0 时页面会请求根下的 `/__anno/…`，内网直连能写回、经 `/pv/` 写不回（`engineering-context/dependencies/dw-system.md`）。

## 防火墙端口池（管理员在宿主的终端执行一次，本服务与会话内的代理都不代执行）

开启 `preview_proxy` 时不需要本节：预览端口不对外，自检直接通过。

预览端口靠 dwc 的 pf 锚点对局域网放行，放行集合在安装期定下，门户只校验、不索取权限：

1. 在 dwc 的 `config.toml` 的 `[sub] allow_inbound` 里声明端口池内每个端口与每个网段，形态 `<端口>@<网段>`（例如 `7310@192.168.0.0/16`，范围与网段取 `config.json` 的 `preview_ports`、`inbound.cidrs`）。
2. 由管理员本人在终端执行 `dwc install --system`，不在前面加 `sudo`。
3. 对工作区根做一次 `dwc grant <data_dir>/workspaces`。
4. 回到仓库根自检：`npm run -s cli -- check-firewall --config config.json`，退出码 0 才表示放行条齐全。

端口池或网段变更要重复 1–2，并同步改 `config.json`。自检未通过时服务照常启动，但建链接返回 409 并带上面的步骤，`events.log` 记 `port_pool_missing`；补齐后向进程发 `SIGHUP` 重载即恢复。

## 系统通知（可选：点击打开管理台）

门户在宿主上为新求助、求助超时与各类告警弹 macOS 系统通知（`notify.system`，默认开）。没装 terminal-notifier 时通知经 `osascript` 发出，系统把它算在「脚本编辑器」名下，点击只会打开脚本编辑器。要点击直接打开管理台，在宿主的终端装一次：

```sh
brew install terminal-notifier
```

装好后不用改配置也不用重启：门户每发一条通知都会依次找 `/opt/homebrew/bin/terminal-notifier`、`/usr/local/bin/terminal-notifier`；装在别处时把绝对路径写进 `notify.notifier_path` 并重载。门户在后台运行，直接执行 app 包里的程序时 macOS 不会弹授权询问，事件日志里会记 `terminal-notifier 退出码 3（Notifications are not allowed for this application）` 并回落 `osascript`；先在终端用「打开应用」的方式启动一次让系统登记并弹出询问，选允许：

```sh
open -n "$(brew --prefix terminal-notifier)/terminal-notifier.app" --args -title 测试 -message 授权一下
```

没弹询问时到「系统设置 → 通知 → terminal-notifier」手动打开（也可在那里调成横幅或提醒）。点击效果：

| 通知 | 点击打开 |
|---|---|
| 新求助、求助超时 | 求助收件箱（`http://127.0.0.1:<listen.admin.port>/admin/#/inbox`），在那里答 |
| 与某条链接有关的其他告警（新 IP、回合超时、运行器失败、代理提醒等） | 该链接的管理台详情（`…/admin/#/links/<链接编号>`） |
| 其他告警、管理台「发一条测试通知」 | 管理台首页 |

点击分流以核心 eng-spec FR-014 为准，上表是它的摘要。浏览器没登录管理台时先显示登录页，登录后停在同一页面。同一条链接的求助通知（含超时）、同一条链接的其他告警、同一类不属于链接的告警各只留最新一条，旧的被替换。terminal-notifier 起不来或非零退出时这一条改用 `osascript` 发出，原因写进 `<data_dir>/events.log`（类型 `system_notify_failed`）。没有通知权限时 terminal-notifier 以退出码 3 退出、门户改用 `osascript` 发出这一条（2026-12-09 在宿主实测）；收不到或点开仍是脚本编辑器时，到「系统设置 → 通知」里检查它的权限。

### 通知图标（可选）

通知左侧的图标只取发送程序自己的图标，terminal-notifier 没有按条更换的参数，所以默认是终端图标。要显示门户图标，在宿主终端以管理员本人身份运行（不要 sudo，也不要在座位或代理会话里运行，那里的 HOME 不是真实家目录，脚本会拒绝）：

```sh
bash deploy/notifier/make-notifier.sh
```

它把 terminal-notifier.app 复制成 `~/Applications/AgentPortalNotifier.app`（独立 bundle id `com.weidwonder.agent-portal.notifier`、名称「Agent 门户」、图标取 `deploy/notifier/icon.svg`），重新自签名并向系统登记，最后弹一条通知请求授权（选允许；没弹就到「系统设置 → 通知 → Agent 门户」打开）。临时文件放 `~/Library/Caches/agent-portal-notifier-build`。然后把脚本最后打印的路径写进 `notify.notifier_path` 并 SIGHUP 重载。换图标就替换 `icon.svg` 重跑；Homebrew 升级 terminal-notifier 后副本不会跟着更新，也要重跑。terminal-notifier 不在 Homebrew 默认位置时用 `TN_APP=<app 路径>` 指定。

## 检查与常驻

```sh
npm run -s cli -- check-config --config config.json     # 配置、场景目录、核心文本与全局说明的静态检查
npm run -s cli -- render-plist --config config.json > ~/Library/LaunchAgents/com.agent-portal.plist
plutil -lint ~/Library/LaunchAgents/com.agent-portal.plist
mkdir -p data/logs
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.agent-portal.plist
```

命令一律带 `npm run -s`：不带 `-s` 时 npm 会先打印命令横幅，重定向到 plist 文件会把它写坏。

模板 `deploy/com.agent-portal.plist.tpl` 渲染时填入本机 node 的绝对路径、仓库路径与配置路径；`EnvironmentVariables.PATH` 含 node 所在目录、当前用户的 `~/.local/bin`（dwc 默认安装位置）、`/opt/homebrew/bin`、`/opt/homebrew/opt/node@22/bin`、`/usr/local/bin`、`/usr/bin` 与 `/bin`，所以 launchd 拉起的进程以及它派发的会话里 `node` 都可用。

## 日常

| 操作 | 命令 |
|---|---|
| 重载配置、场景与守则 | `launchctl kill SIGHUP gui/$(id -u)/com.agent-portal`；`data_dir`、`listen`、`preview_ports`、`preview_proxy` 与口令哈希需要重启才生效，重载时忽略并在输出里列出 |
| 重启 | `launchctl kickstart -k gui/$(id -u)/com.agent-portal` |
| 停止 | `launchctl bootout gui/$(id -u)/com.agent-portal` |
| 日志 | `data/logs/portal.out.log`、`data/logs/portal.err.log`；需要人处理的事件在 `<data_dir>/events.log` |
| 管理台 | 浏览器打开 `http://127.0.0.1:<listen.admin.port>/admin/` |

服务异常退出由 launchd 重新拉起，链接状态、队列与回合进度从 `<data_dir>` 恢复；起会话失败过的链接重启后不自动重试，在管理台点「重试」。
