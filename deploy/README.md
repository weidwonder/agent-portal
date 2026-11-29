# 部署说明

门户是宿主上的一个常驻 Node 进程（Node 22），由 launchd 在用户登录会话里拉起，三个监听：客户端（对外）、管理（回环）、代理（回环）。

## 前置

- 宿主已装 Node 22（`node -v`），已装 dwc 且当前用户能执行 `dwc sub run --help`。
- 在仓库根执行一次 `npm ci`（运行入口由 tsx 加载 TypeScript，没有构建步骤）。
- 复制 `config.example.json` 为 `config.json` 并按本机填写：`public_base`（发给对方的链接前缀，局域网或 EasyTier 地址）、`projects`、`skills_dir`、`runner.dwc.seats`、`preview_ports`、`inbound.cidrs`。`admin` 与 `agent` 监听必须是回环地址，否则拒绝启动。

## 管理员口令

```sh
printf '%s\n' '<口令，至少 8 个字符>' | npm run -s cli -- init-admin --config config.json
```

口令只以 scrypt 哈希写进 `admin.password_hash`，明文不落盘。要改口令，优先用管理台「设置 → 管理口令」（立即生效，其他登录会话失效，同时写回配置文件）；用 `init-admin` 直接改文件后必须重启进程才生效（`SIGHUP` 重载会保留旧哈希，并在输出里列出 `admin.password_hash` 被忽略）。

## 访问方式与部署限制

- 管理台只能用 `http://127.0.0.1:<端口>/admin/` 或 `http://localhost:<端口>/admin/` 访问：管理接口对所有请求校验 `Host`，用机器名或局域网地址打开会收到 403。
- 不支持在客户端口前放反向代理：自测链接靠连接的来源 IP 判断是否本机，IP 锁与来源限流也按来源 IP 计；同机反向代理会让所有请求都显示成本机来源。对方的电脑直接连客户端口。
- 以「不同电脑」为单位区分客户端：同一台电脑上的多个 AI 窗口来源 IP 相同，互相看不到对方的发话。

## 防火墙端口池（管理员在宿主的终端执行一次，本服务与会话内的代理都不代执行）

预览端口靠 dwc 的 pf 锚点对局域网放行，放行集合在安装期定下，门户只校验、不索取权限：

1. 在 dwc 的 `config.toml` 的 `[sub] allow_inbound` 里声明端口池内每个端口与每个网段，形态 `<端口>@<网段>`（例如 `7310@192.168.0.0/16`，范围与网段取 `config.json` 的 `preview_ports`、`inbound.cidrs`）。
2. 由管理员本人在终端执行 `dwc install --system`，不在前面加 `sudo`。
3. 对工作区根做一次 `dwc grant <data_dir>/workspaces`。
4. 回到仓库根自检：`npm run -s cli -- check-firewall --config config.json`，退出码 0 才表示放行条齐全。

端口池或网段变更要重复 1–2，并同步改 `config.json`。自检未通过时服务照常启动，但建链接返回 409 并带上面的步骤，`events.log` 记 `port_pool_missing`；补齐后向进程发 `SIGHUP` 重载即恢复。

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
| 重载配置、场景与守则 | `launchctl kill SIGHUP gui/$(id -u)/com.agent-portal`；`data_dir`、`listen`、`preview_ports` 与口令哈希需要重启才生效，重载时忽略并在输出里列出 |
| 重启 | `launchctl kickstart -k gui/$(id -u)/com.agent-portal` |
| 停止 | `launchctl bootout gui/$(id -u)/com.agent-portal` |
| 日志 | `data/logs/portal.out.log`、`data/logs/portal.err.log`；需要人处理的事件在 `<data_dir>/events.log` |
| 管理台 | 浏览器打开 `http://127.0.0.1:<listen.admin.port>/admin/` |

服务异常退出由 launchd 重新拉起，链接状态、队列与回合进度从 `<data_dir>` 恢复；起会话失败过的链接重启后不自动重试，在管理台点「重试」。
