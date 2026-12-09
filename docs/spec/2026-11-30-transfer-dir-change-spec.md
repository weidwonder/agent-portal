---
lifecycle: active
superseded_by: ''
archived: ''
last_confirmed: '2026-12-08'
authority_refs:
  - 'scenario.json 的 transfer_dir 字段与往来文件落盘位置（FR-057、AC-075）'
  - 'LinkRecord.workspace.transfer、FileRecord.path'
  - '代理会话 confine_ro 含链接 transfer 目录'
---

# 变更说明 — 往来文件存到助手指定目录的 .tmp/transfer/

- **Owner**：solo；拍板人 weidwonder（任务书给定全部需求）
- **写作进度**：Done
- **Triage**：第 2 问「谁可以做什么、敏感信息保护」为是（代理新增一处只读目录、门户新增往来文件写出位置并加防护）→ 走完整流程；改动只在 agent-portal 单仓、solo，Overview 按 `步骤-1-7` 的判据跳过，需求与设计并入现行规格：FR-057、AC-075、§4.16、Invariant 9、§8.1 兼容取舍（core-eng-spec），§3.3 文件往来段（设计），测试方案 AC-075 行。第 1、3、4 问为否（不改智能能力、不搬迁历史数据——旧链接不迁移、不改指标与对外承诺）。大架构判据：主干路形状不变（落盘位置与读写范围的取值变化），不命中。

## 改什么（现状 → 期望）

现状：往来文件存门户 `data/`（存档副本）与工作区 `inbox/`，与助手实际服务的项目目录无关。
期望：场景声明 `transfer_dir`（缺省取 dir/project 参数所选目录），往来文件存到其 `.tmp/transfer/<日期>-<备注名>-<链接id>/{收到,发出}/`。

需求与验收的权威文本在 core-eng-spec 的 FR-057 与 AC-075，本页不重复展开；设计取舍：

- 占位符写 `{param:<键>}`（与任务书一致），不并入既有 `{params.<键>}` 模板变量，因为只在 `transfer_dir` 里有意义、且要在加载期单独校验；
- 同一份本体：有 transfer 目录时只存「收到」「发出」里的那一份，不再在 `data/` 另存副本（任务书「发出的文件复制一份到发出留档」即该份）；
- 同内容重复上传只存一份、记录指向已有本体，删除共用本体等最后一条；
- 代理只读该链接的 transfer 目录（含「收到」「发出」），守则第 4 条与通用说明相应补一句例外；
- `PORTAL_INBOX` 与新变量 `{transfer_in}` 同值，宿主动作读附件不必改。

## 过稿记录

- 2026-11-30｜任务书给定全部需求，本页与 FR-057 未另行过目｜拍板人 weidwonder｜合并前请他过目；评审门（2026-11-30）轴集合 {A,B,C,D}+安全关注，P0 无，P1 三条（CHANGELOG 不兼容条目格式、AC-023 与附录 B 口径）已修，其余 P2 见下。

## 兼容取舍

见 core-eng-spec §8.1：有 dir/project 参数的场景新链接立即改存项目目录（不兼容），已有链接与无目录参数的场景照旧；拍板人 weidwonder（任务书）。

## 替换清单

| 被取代物 | 类型 | 取代者 | 处置 | 保留理由 + 到期日 |
|---|---|---|---|---|
| 有目录参数场景里 `data/links/<id>/files/` 本体与工作区 `inbox/` 副本 | 存放位置 | transfer 目录 | 新链接不再产生 | — |
| `data/links/<id>/files/` 与 `inbox/` 布局 | 存放位置 | — | 保留：没有目录参数的场景与旧链接仍用 | 无目录参数的场景（如 empty-dir）没有项目目录可存；旧链接不迁移，随链接清理自然消失（到期日：无，随场景存在） |

## 验收

见 core-eng-spec AC-075；测试：`tests/unit/transfer.test.ts`、`tests/integration/transfer-dir.test.ts`。
