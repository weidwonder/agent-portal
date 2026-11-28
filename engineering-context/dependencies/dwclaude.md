# 依赖声明：dwclaude

- 上游与当前版本：dwclaude 命令行（dwc sub、dwc quota） @ 以本机安装为准，未锁版本
- 确认时间：2026-11-28

## 用到的部分
| 接口名 | 调用点（文件:行） | 注意事项 |
|---|---|---|
| run --help | src/runner/dwc.ts:49 | 由输出是否含 --cwd、--confine-rw、--confine-ro、--append-system-prompt-file、--global-instructions、--allow-inbound 得出能力；启动自检也跑它（src/core/portal.ts:267） |
| run（--task-file --seat --model --effort） | src/runner/dwc.ts:65 | 输出必须含 confined 与 guarded 为真，否则停会话并拒绝 |
| run 限定参数（--cwd --confine-rw --confine-ro） | src/runner/dwc.ts:68 | 自测链接不带限定；缺这些旗标且非自测一律拒绝启动 |
| run 守则参数（--append-system-prompt-file --global-instructions） | src/runner/dwc.ts:73 | 两份文件必须在任何可写根之外 |
| run --allow-inbound | src/runner/dwc.ts:74 | 形态 <端口>@<网段>；输出含「放行未装入」时置端口池未装 |
| send | src/runner/dwc.ts:98 | 超过 128 KB 的消息写进收件目录文件再发「详见 <路径>」 |
| result | src/runner/dwc.ts:106 | 在跑时不带轮次，对外轮次只增不减 |
| stop | src/runner/dwc.ts:115 | 会话已不在登记里（unknown_name）按停止成功 |
| quota | src/core/portal.ts:190 | 输出读不到按额度未知处理，选座取座位列表第一个并告警 |

## 注意事项
dwc 的真实输出样本只有 quota 固化过；run、send、stop、run --help 的样本是合成的（见 tests/fixtures/dwc/README.md），联调时需用真实输出替换。
