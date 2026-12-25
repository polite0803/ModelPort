# ModelPort 仓库文档索引

> 适用版本：v1.8.40 ｜ 最后核对：2026-11-30 ｜ 状态：现行（仅覆盖仓库残留文档）

仓库 `docs/` 只保留生成型数据票据、上游快照、截图与这几份残留文档；设计、计划、审计与
功能手册的唯一入口已迁到 Obsidian 知识库 `[[02 项目/项目工作区/ModelPort-cb344be0/01 Docs]]`，
完整参考是 `[[02 项目/项目工作区/ModelPort-cb344be0/docs/AGENTS-full]]`。新增或移动项目文档
请写进知识库并更新 `01 Docs`，不要向仓库 `docs/` 落盘；仓库里残留的文件仍需同步更新本索引，并运行
`node scripts/check-doc-index.mjs` 核对（已接入 `npm run gate`）。

当文档与代码冲突时，以代码和知识库完整参考为准。行为改变时，请在同一个改动里更新知识库笔记。

## 从哪里开始

| 你想做什么 | 先读 |
| --- | --- |
| 安装应用并发第一个请求 | [`../README.md`](../README.md)、[`../README_CN.md`](../README_CN.md) |
| 写代码前了解硬规则 | [`../AGENTS.md`](../AGENTS.md) |
| 查项目文档清单 / 设计与计划 / 功能手册 | Obsidian 知识库 `01 Docs`（本仓库不再保留这些目录） |
| 查某个子系统的完整说明 | [`AGENTS-full.md`](AGENTS-full.md)（知识库同名笔记为准） |
| 添加聚合条目、登录账号渠道或自定义供应商 | [`providers/README.md`](providers/README.md)、[`../AGENTS.md`](../AGENTS.md) |
| 查上游快照来源与校验和 | [`upstream/`](upstream/) |
| 修改生成型额度/价格/能力表 | [`data/`](data/)、[`../AGENTS.md`](../AGENTS.md) |
| 改协议字段前对照官方全集 | [`protocol/`](protocol/) |
| 查看 README 使用的截图 | [`screenshots/`](screenshots/) |

## 仓库残留文档

| 文档 | 说明 |
| --- | --- |
| [`AGENTS-full.md`](AGENTS-full.md) | 完整子系统参考的仓库副本；权威版本是知识库同名笔记 |
| [`providers/README.md`](providers/README.md) | 三类供应商的短索引；供应商笔记正文在知识库 |
| [`upstream/workbuddy-v2.5.1/README.md`](upstream/workbuddy-v2.5.1/README.md) | WorkBuddy v2.5.1 逐字快照的来源、校验和与用途 |
| [`protocol/README.md`](protocol/README.md) | 官方协议契约快照与字段处置登记表的用法、四类处置、更新流程 |

数据票据与生成物的对应关系：

| 票据 | 生成物 | Builder |
| --- | --- | --- |
| `data/models-dev-cost.json` | `src/shared/aggregatePricing.ts` | `scripts/build-aggregate-pricing.mjs` |
| `data/models-dev-capabilities.json` | `src/shared/aggregateCapabilities.ts` | `scripts/build-aggregate-capabilities.mjs` |
| `data/free-quota-research/*.json` | `src/shared/aggregateQuota.ts` | `scripts/build-aggregate-quota.mjs` |

## 维护规则

- 新文档写进 Obsidian 知识库，并在 `01 Docs` 登记；仓库 `docs/design/`、`docs/plan/`、
  `docs/audit/`、`docs/features/` 不再重建，知识库是这些内容的唯一真相。
- 仓库残留 Markdown 改动时同步更新本索引，保持「没有孤立文件、没有失效链接」；
  `node scripts/check-doc-index.mjs` 会核对这两条。
