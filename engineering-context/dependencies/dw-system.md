# 依赖声明：dw-system

- 上游与当前版本：dw-system 仓库的 dw-prd 技能（`dw-system/skills/dw-prd`） @ 4.1.0 起可用（只用 4.1.0 已有的导出）；页面在路径前缀下写回需要 `feat/anno-base`（26b61f8）合入后的框架；测试快照 `tests/fixtures/dw-prd/skill/` 取自 26b61f8
- 确认时间：2026-12-09

## 用到的部分
| 接口名 | 调用点（文件:行） | 注意事项 |
|---|---|---|
| preview.mjs 可被 import（不执行命令） | scenarios/prd/tools/serve.mjs:226 | 路径由 `--dw-prd` 传入，prd 场景取 `{skills_dir}/dw-prd/scripts/preview.mjs`（scenarios/prd/scenario.json:52）；缺下列任一导出即拒绝启动 |
| renderServedPage | scenarios/prd/tools/serve.mjs:413 | 换上当前框架并打序号戳；第三个参数 `{ annoBase }` 不用，`anno-base` 由 serve.mjs 自己写入（替换已有的），所以 4.1.0 也能用 |
| writeAnnotations | scenarios/prd/tools/serve.mjs:373 | ctx 传 `{origin:'page', local:false, addr, me, now}`；`local` 恒为否（经门户转发时都来自回环）；返回字段 `changed`、`html`、`data`、`person`、`renamed`、`assigned`、`marks`、`anchors`、`unanchored`、`denied` 原样进同步响应；抛出带 `errCode` 与 `status` 的 SyncError |
| isPrototype | scenarios/prd/tools/serve.mjs:344 | 非原型页只读、原样发出 |
| layoutHash、contentHash | scenarios/prd/tools/serve.mjs:351 | status 与 sync 响应的 `layout`、`content` |
| 批注协议 `/__anno/status`、`/__anno/sync`、`/__anno/ask`、`/__anno/wait` | scenarios/prd/tools/serve.mjs:438 | 请求与响应字段以 dw-prd `preview.mjs` 的 serve 为准；`wait` 不支持（404）；`checkPayload`、读批注块、版本哈希是本地同语义实现（上游未导出） |
| 页面接口前缀 `<meta name="anno-base">` | scenarios/prd/tools/serve.mjs:418 | 值只能是 `./` 或若干个 `../`；`anno.js` 读不到时退回根路径 |

## 注意事项
升级 dw-prd 时按 dw-system 根 `CHANGELOG.md` 的 `不兼容` 条目与上表接口名取交集；改了协议字段要同步 `serve.mjs` 并重新复制测试快照（`scripts/preview.mjs`、`assets/templates/ui-prototype.html`、`assets/templates/ui-prototype-framework/` 下的 css、js、svg），再用快照重新生成 `tests/fixtures/dw-prd/prototype.html`（`init` + `slot --set screens`）。
