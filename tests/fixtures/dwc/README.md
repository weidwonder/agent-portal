# dwc 输出夹具

- `quota.json`、`result-running.json`、`result-done*.json`、`result-failed*.json`、`result-stopped.json`、`error-unknown-name.json`、`run-help-legacy.txt`：2026-11-28 在座位内取自真实 `dwc quota` / `dwc-sub result` / `dwc-sub stop` 输出；result 的正文与会话名已替换为短样本，结构与字段未动。
- `quota-edge.json`：按真实字段形态合成的选座边界样本。
- `run-ok.json`、`send-ok.json`、`stop-ok.json`、`run-help.txt`：合成。当前座位内的 dwc-sub 尚无限定参数，无法取到成功的 run 输出；dwclaude 合入后由 S13 用真实输出替换。`stop-ok.json` 的 JSON 形态与真实输出不符：真实 `dwc stop` 成功只输出纯文字「已收割 <名>（<状态>）」、退出码 0。
