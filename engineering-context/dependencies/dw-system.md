# 依赖声明：dw-system

- 上游与当前版本：dw-system 仓库的 dw-prd 技能（`dw-system/skills/dw-prd`） @ 4.1.0 起可用（只用 4.1.0 已有的导出）；页面在路径前缀下写回、原子写防符号链接需要 `feat/anno-base`（3dfa12f）合入后的版本；测试快照 `tests/fixtures/dw-prd/skill/` 取自 3dfa12f
- 确认时间：2026-12-09

## 用到的部分

接口名先写上游 CHANGELOG 用的名字，括号里是本项目用到的具体符号。

| 接口名 | 调用点（文件:行） | 注意事项 |
|---|---|---|
| `preview.mjs`（被 import、不执行命令） | scenarios/prd/tools/serve.mjs:240 | 路径由 `--dw-prd` 传入，prd 场景取 `{skills_dir}/dw-prd/scripts/preview.mjs`（scenarios/prd/scenario.json:52）；真实路径在工作目录之内、缺下列任一导出都拒绝启动 |
| `serve 发出的页面`（`renderServedPage`） | scenarios/prd/tools/serve.mjs:449 | 换上当前框架并打序号戳；第三个参数 `{ annoBase }` 不用，`anno-base` 由 serve.mjs 自己写入（替换已有的），所以 4.1.0 也能用 |
| `原型批注框架`（`<meta name="anno-base">`） | scenarios/prd/tools/serve.mjs:454 | 值只能是 `./` 或若干个 `../`；页面读不到时退回根路径。4.1.0 的框架不读它，经 `/pv/` 转发时写不回 |
| `slot / reply / screen` 写入锁与原子写（`writeAnnotations`） | scenarios/prd/tools/serve.mjs:397 | ctx 传 `{origin:'page', local:false, addr, me, now}`；`local` 恒为否（经门户转发时都来自回环）；返回值转写进同步响应：`html` 转成 version、layout、content 三个哈希，`person` 转成 `me`，`assigned` 转成 `ids`，`changed`、`data`、`marks`、`anchors`、`unanchored`、`denied` 原样；出错抛带 `errCode` 与 `status` 的 SyncError。4.1.0 的原子写临时文件名可预测、跟随符号链接，宿主进程在代理可写的预览目录里写盘时有被引导写到目录外的风险，须用 3dfa12f 之后的版本 |
| `serve 对非原型文件`（`isPrototype`） | scenarios/prd/tools/serve.mjs:368 | 非原型页只读、原样发出 |
| `/__anno/status` 的 `layout` / `content`（`layoutHash`、`contentHash`） | scenarios/prd/tools/serve.mjs:375 | status 与 sync 响应的 `layout`、`content` |
| `POST /save`、`/__anno/status`、`/__anno/sync`、`/__anno/ask`、`/__anno/wait` | scenarios/prd/tools/serve.mjs:474 | 请求与响应字段以 dw-prd `preview.mjs` 的 serve 为准；`save` 回 410；`wait` 不支持（404）；`checkPayload`、版本哈希是本地同语义实现（上游未导出） |
| `prd-annotations@2`（批注块的 `people`：`name`、`prefix`、`clients`） | scenarios/prd/tools/serve.mjs:370 | status 的 `people` 与 `me` 由本地 `readAnnoBlock`（serve.mjs:197）直接读批注块得出；schema 改了要同步 |

## 注意事项
升级 dw-prd 时按 dw-system 根 `CHANGELOG.md` 的 `不兼容` 条目与上表接口名取交集；改了协议字段要同步 `serve.mjs` 并重新复制测试快照（`scripts/preview.mjs`、`assets/templates/ui-prototype.html`、`assets/templates/ui-prototype-framework/` 下的 css、js、svg），再用快照重新生成 `tests/fixtures/dw-prd/prototype.html`（`init` + `slot --set screens`）。
