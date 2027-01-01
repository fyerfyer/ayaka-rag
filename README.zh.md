# ayaka-rag

[![CI](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml/badge.svg)](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40ayaka-rag%2Fcore.svg)](https://www.npmjs.com/package/@ayaka-rag/core)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/fyerfyer/ayaka-rag/blob/main/LICENSE)

[English](https://github.com/fyerfyer/ayaka-rag/blob/main/README.md) | 简体中文

轻量、可嵌入、evidence-first 的 TypeScript RAG SDK（仅检索，不生成答案）。它把文档解析为 SQLite 中的 canonical evidence，构建可重建的词法（FTS5 BM25）与向量（Qdrant）投影，并返回带稳定 citation 锚点的结构化 `SearchResult`。核心不绑定 LLM 或 Agent 框架。

## 特性摘要

- **Evidence-first 契约**：canonical 文档、blocks、表格、单元格、图片、chunks 与 citations 持久化在 SQLite（`<dataDir>/ayaka.sqlite3`）；检索返回 `hits` 与预算化 `context`，带稳定 `citation`（`CONTRACT_VERSION = "5"`）。
- **混合检索**：FTS5 word BM25 + 精确标识符匹配 + Qdrant dense 检索，加权 RRF 融合；配置 rerank 后默认启用 TEI-style HTTP rerank（可按配置或逐查询关闭）。
- **结构化证据**：表格原始文本投影为 `table_schema`/`table_row` chunks（表头路径、rowSpan 续行、caption/heading 上下文），图片 caption 绑定为文本或独立 `image` chunks；`getTable`/`getMedia` 可回解完整证据；不做数值/货币/单位清洗或表格计算。
- **文档版本与生命周期**：同一 `sourcePath` 内容更新自动版本化（`version` 递增、旧投影/向量/artifacts 清理）、扁平 `userMetadata` 与 metadata filter、`listDocuments`/`getDocument`/`deleteDocuments`、`repairIndex` 对账修复。
- **内置持久入库**：SQLite `ingest_jobs` + 首次 `submitDocuments()` 懒启动的进程内 worker；无需独立服务、CLI 或 Redis。
- **严格 fail-fast**：严格配置/参数校验、索引就绪校验、稳定错误类/错误码、显式 `close()` 排空语义。
- **最小依赖**：8 个运行时依赖；无 LLM/Agent 框架依赖。可选只读工具包 [`@ayaka-rag/tools`](https://github.com/fyerfyer/ayaka-rag/tree/main/packages/tools) 提供框架无关的 JSON Schema 工具，供宿主 Agent 使用。

## 环境要求与安装

- Node.js `>=22.12.0`（ESM）。
- 外部服务：
  - MinerU 兼容 HTTP 解析服务（默认 `MinerUAdapter`）；可注入自定义 `Parser`。
  - Qdrant（默认 `QdrantVectorStore`）；可注入自定义 `VectorStore`。
  - 必需：OpenAI-compatible embedding HTTP endpoint（`POST /embeddings`）。

```bash
npm install @ayaka-rag/core
# 或 pnpm add @ayaka-rag/core / yarn add @ayaka-rag/core
```

## 快速开始

```ts
import { Rag } from "@ayaka-rag/core";

const rag = await Rag.open({
  dataDir: "./kb",
  language: "zh",
  embedding: {
    endpoint: "https://embedding.example.com/v1/embeddings",
    model: "bge-m3",
  },
  mineru: { baseUrl: "https://mineru.example.com" },
  qdrant: { url: "https://qdrant.example.com", collection: "ayaka_chunks" },
  // 可选：配置后默认启用 rerank；retrieval.rerank=false 可全局关闭
  rerank: {
    endpoint: "https://rerank.example.com/rerank",
    timeoutMs: 5000,
    maxCandidates: 64,
    maxTextChars: 4000,
  },
  retrieval: { topK: 10, maxContextChars: 14_000, rerank: true },
});

try {
  // 支持路径/目录、带 metadata 的路径对象，或内存 bytes 对象
  const handle = await rag.submitDocuments(["docs/"]);
  const report = await handle.wait({
    timeoutMs: 60_000,
    onProgress: (progress) => console.log(progress.stage, progress.percent),
  });
  console.log(report.total, report.ingested, report.skipped, report.failed);

  const result = await rag.search("退款政策是什么？", {
    topK: 5,
    // filters: { metadata: { tenant: "acme", public: true } },
    // rerank: false,
    // signal: abortController.signal,
  });
  console.log(result.hits, result.context);

  const firstHit = result.hits[0];
  const document = firstHit ? await rag.getDocument(firstHit.citation.documentId) : null;
  const tableId = firstHit?.citation.locator.tableId;
  const table = tableId === undefined ? null : await rag.getTable(tableId);
  const mediaRef = firstHit?.citation.media?.[0];
  const media =
    firstHit === undefined || mediaRef?.assetName === undefined
      ? null
      : await rag.getMedia(firstHit.citation.documentId, mediaRef.assetName);
  console.log(document, table, media);

  // 按 documentId 或 resolve 后路径删除；按需对账修复向量投影
  await rag.deleteDocuments({ paths: ["docs/old.pdf"] });
  const repair = await rag.repairIndex();
  console.log(repair);
} finally {
  // 宿主负责优雅关闭：close 会排空在途操作并释放锁与本地资源
  await rag.close();
}
```

`Rag.open()` 只做本地配置校验、打开/迁移 SQLite（schema v5）、获取独占 `<dataDir>/.rag.lock` 与构造 adapters；不联网、不启动 worker；首次 `submitDocuments()` 才懒启动内部 worker。

## 公开 API

| 方法 | 用途 |
| --- | --- |
| `Rag.open(config, deps?)` | 打开 `dataDir`；同一 `dataDir` 同时只允许一个存活实例。 |
| `submitDocuments(inputs, opts?)` | 入队路径/目录/路径对象/bytes 输入，返回 `JobHandle`。 |
| `JobHandle` | `id`、`snapshot()`、`wait({ timeoutMs?, onProgress? })`、`cancel(reason?)`、`retry()`。 |
| `search(query, opts?)` | 返回 `SearchResult`（`contractVersion`、`query`、`indexVersion`、`hits`、`context`）。 |
| `listDocuments()` / `getDocument(id)` | 返回稳定公开 `Document` 视图（`id`、`version`、`sourcePath`、`sourceHash`、`filename`、`title`、`pageCount`、`parserVersion`、`createdAt`、`userMetadata`）。 |
| `getTable(tableId)` / `getMedia(documentId, assetName)` | 按 citation 回解完整 canonical 表格或图片字节。 |
| `deleteDocuments({ documentIds?, paths? })` | 删除文档/投影/artifacts，返回 `deleted` 与 `missing`。 |
| `repairIndex()` | 对账 canonical chunks 与向量库（需要 `VectorStore.listPointRefs`）。 |
| `status()` | 精简 `KBStatus` 摘要：`state`、结构化 `issues`、counts、configuration 等。 |
| `close()` | 幂等优雅关闭；关闭后新调用抛 `closed`。 |

## 配置

`RagConfig` 严格校验：未知字段在创建目录/锁之前抛 `ConfigError(code="invalid_config")`。密钥可用 `apiKey` 或 `apiKeyEnv`（二者互斥）。

| 分组 | 关键字段 / 默认值 |
| --- | --- |
| 通用 | `dataDir`（必填）、`language?: "en" \| "zh"`（默认 `"en"`）。 |
| `embedding`（必填） | `endpoint`、`model`；可选 `apiKey`/`apiKeyEnv`、`batchSize=8`、`timeoutMs=120000`、`normalize=true`、`maxInputChars=12000`、`queryPrefix=""`、`documentPrefix=""`（先按 `maxInputChars` 截断原文再拼前缀）。 |
| `mineru` | `baseUrl`（必填）；可选 `tier`、`ocrMode`、`pageRange`、`outputFormats`、`pollIntervalMs`、`timeoutMs`、`requestTimeoutMs`、`version`。 |
| `qdrant` | `url`（必填）；可选 `collection="ayaka_chunks"`、`apiKey`/`apiKeyEnv`、`timeoutMs`。 |
| `rerank` | `endpoint`（必填）；可选 `apiKey`/`apiKeyEnv`、`model`、`timeoutMs=5000`、`maxCandidates=64`（1..100）、`maxTextChars=4000`。 |
| `retrieval` | `topK=10`（1..100）、`maxContextChars=14000`、`rerank?`（配置了 `rerank` 时默认 `true`，否则 `false`）。 |
| `ingest` | `parseConcurrency=2`、`upsertBatchSize=256`。 |

`SearchOptions`：`topK`、`maxContextChars`、`filters`（`documentIds`、`pages`、`chunkTypes`、`excludeChunkTypes`、非空 `metadata`）、`rerank`、`onTrace`、`signal`。filters 下推到词法 SQL、dense 过滤与 neighbor 判定。详见 [docs/user/retrieval.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/retrieval.md)。

## 输入、metadata 与文档生命周期

- 路径输入 resolve 为绝对本地路径；目录按支持类型确定性展开。路径对象 `{ path, metadata? }` 的 metadata 会继承到目录展开的每个文件。
- 字节输入 `{ data: Uint8Array, filename, mimeType?, metadata? }` 原子 staging 到 `<dataDir>/cache/submissions/`，逻辑 `sourcePath` 为 `memory:<filename>`；不提供 URL 下载。
- `UserMetadata` 为扁平 `Record<string, string | number | boolean>`；`SearchFilters.metadata` 按 key/value 逐项精确 AND 匹配。
- 同一 `sourcePath` 同内容默认 skip（除非 `force`/parser 指纹变化，或仅 `userMetadata` 变化——仅 metadata 变化会重解析并更新 metadata，保持 `documentId`/`version` 不变）；同路径内容变化生成新 `documentId`、`version + 1` 并清理旧投影；不同路径相同内容 skip 并保留已有文档的 `sourcePath`（即使 `force: true`）。
- `Citation.source.uri` 等于 `Document.sourcePath`（绝对路径或 `memory:<filename>`，绝不暴露 staging 路径）；它是本地来源标识，不是保证可对外的 URL，宿主向终端用户展示前应自行脱敏/映射。
- schema 迁移在打开时事务执行：v3 增加 `documents.version` 与索引，v4 增加 `documents.user_metadata_json`，v5 增加增量投影/摘要状态与索引；数据库版本高于 v5 时 fail fast 抛 `StorageError(schema_mismatch)`。
- 详见 [docs/user/documents.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/documents.md) 与 [docs/user/queue.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/queue.md)。

## 注入 Adapters 与证据边界

自定义 `Parser`/`VectorStore` 作为 `Rag.open` 第二参数传入：`Rag.open(config, { parser, vectorStore })`；SPI 类型位于子路径 `@ayaka-rag/core/adapters`。注入时对应 `mineru`/`qdrant` 配置必须省略，成功 open 后所有权转移给 `Rag`。

```ts
import { Rag } from "@ayaka-rag/core";
import type { Parser, VectorStore } from "@ayaka-rag/core/adapters";

const rag = await Rag.open(
  {
    dataDir: "./kb",
    embedding: { endpoint: "https://embedding.example.com/v1/embeddings", model: "bge-m3" },
  },
  { parser: createMyParser(), vectorStore: createMyVectorStore() },
);
```

运行边界：

- 同一 `dataDir` 同时只允许一个存活 `Rag` 实例（`.rag.lock`，冲突抛 `RagLockedError`）。入库、`deleteDocuments`、`repairIndex` 由 `<dataDir>/.ingest.lock` 串行化（仅支持单主机单写者）。
- `Rag.close()` 立即拒绝新调用、等待 active job 与在途 `search`/`status`/`deleteDocuments`/`repairIndex` 结束，再关闭 adapters/SQLite 并释放锁。宿主应在 `SIGINT`/`SIGTERM` 显式调用；库不注册进程退出钩子，也不提供强制关闭。
- 向量写入带可见性屏障：Qdrant 中间批 `wait: false`、最后一批 `wait: true` 后提交 SQLite，保证入库完成即可检索。清理失败显式抛错（`VectorStoreError(cleanup_failed)` / `StorageError(artifact_error)`）；`repairIndex()` 在 canonical 数据与 manifest 存在时对账孤儿/缺失向量点。
- 不提供 LLM/答案生成、`ask`/`asTool`、MCP/HTTP/CLI 服务、query decomposition/rewrite、表格计算/数值清洗、VL embedding/page-as-image、RBAC/多租户或 URL 下载。
- `status().issues` 使用稳定 `KBStatusIssueCode`：`manifest_missing`、`no_chunks`、`index_stale`、`projection_missing`、`vector_count_mismatch`、`vector_store_unavailable`。

## 可选只读工具包

`@ayaka-rag/tools` 是独立包（本仓库 `packages/tools`），只依赖 `@ayaka-rag/core` 公开 API，无框架/LLM 依赖；提供框架无关的 JSON Schema 工具描述，供宿主 Agent 包装到 MCP、AI SDK 或函数调用：

```bash
npm install @ayaka-rag/core @ayaka-rag/tools
```

```ts
import { Rag } from "@ayaka-rag/core";
import { createRagTools } from "@ayaka-rag/tools";

const tools = createRagTools(rag);
const result = await tools.search.execute({ query: "退款政策", topK: 5 });
const doc = await tools.get_document.execute({ documentId: "doc-..." });
const table = await tools.get_table.execute({ tableId: "t-..." });
const media = await tools.get_media.execute({ documentId: "doc-...", assetName: "fig.png" });
```

工具只读（`search`、`get_document`、`get_table`、`get_media`），保留 core 的 `SearchResult`/`Citation`/`chunkId`/version 语义；`get_media` 输出 JSON 可序列化的 `{ documentId, name, mimeType, byteLength, dataBase64 }`。详见 [packages/tools/README.md](https://github.com/fyerfyer/ayaka-rag/blob/main/packages/tools/README.md)。

## 文档

- 架构概览：[docs/ARCHITECTURE.md](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/ARCHITECTURE.md)
- 详细用户文档：
  - [入库队列与任务生命周期](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/queue.md)
  - [文档版本、metadata 与修复](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/documents.md)
  - [检索、过滤、取消与关闭](https://github.com/fyerfyer/ayaka-rag/blob/main/docs/user/retrieval.md)
- 工具包：[packages/tools/README.md](https://github.com/fyerfyer/ayaka-rag/blob/main/packages/tools/README.md)

## 开发

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:package
./scripts/check.sh

# 本地 fixture 微基准（无外部服务）
pnpm build && node scripts/benchmark.mjs
pnpm build && node scripts/benchmark-storage.mjs

# 可选 gated 集成测试（真实 MinerU/Qdrant/embedding/rerank 服务可用时）
AYAKA_INTEGRATION=1 pnpm test:integration
```

CI（`.github/workflows/ci.yml`）在 Node 22.x/24.x 上运行 typecheck、lint、test、build 与 package 校验。推送 `vX.Y.Z` tag 时，`.github/workflows/release.yml` 校验 tag 与两个包版本一致、打包 tarball、通过 npm Trusted Publishing（OIDC）发布并创建 GitHub Release；`workflow_dispatch` 为 dry-run（不发布）。运行时依赖固定为 8 项：`better-sqlite3`、`@qdrant/js-client-rest`、`cheerio`、`marked`、`uuid`、`p-retry`、`p-map`、`zod`。

## License

MIT
