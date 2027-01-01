# ayaka-rag

[![CI](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml/badge.svg)](https://github.com/fyerfyer/ayaka-rag/actions/workflows/ci.yml)

轻量、可嵌入的 TypeScript RAG SDK（evidence-first）。

- 默认解析器：MinerU HTTP（`MinerUAdapter`）
- 向量检索：Qdrant dense（`QdrantVectorStore`；写入过滤/修复所需最小 payload，search 仅读取 `chunk_id`/`vector_hash`；入库中间批 `wait:false`、最后一批 `wait:true` 作为可见性 barrier）
- 词法检索：SQLite FTS5 word BM25（`better-sqlite3`）
- 结构化证据：表格原始文本默认投影为 `table_schema/table_row` chunks（结构 header paths、rowSpan 续行标签与 caption/最近 heading 上下文；行截断遗漏时才回退 `table_cell`；不做数值/货币/单位/scale 清洗）；图片 caption/description 按 `inline_neighbor` 绑定到同页同 section 文本 chunk 或生成独立 `image` chunk，Citation 可带 media/figure 元数据；图片资产支持 png/jpg/jpeg/webp/bmp（normalizer 识别 `image/bmp`/`image/x-ms-bmp`、`.bmp` 来源与 `BM` magic bytes；自定义 Parser 同名资产确定性重命名为 `-2`/`-3` 不覆盖）；共享单一格式/MIME 表
- 可选 Rerank：TEI-style HTTP `/rerank`；配置 `rerank.endpoint` 后默认启用，可按配置或每查询关闭；默认候选池 64（`maxCandidates` 可配置 1..100）；输入文本按 exact identifier 或正文 lexical coverage 决定是否附带文档 metadata；可选 `rerank.model` 配置后写入请求体；运行期失败经有界重试后抛公开 `RerankError`（fail fast，不静默降级）
- Embedding：OpenAI-compatible HTTP endpoint（必需，配置完整 `endpoint` URL）；可选 `queryPrefix`/`documentPrefix` 分别用于查询与文档请求（先按 `maxInputChars` 截断原文再拼前缀）；`maxInputChars` 与前缀变化会被 manifest 兼容检查识别为 `index_stale`
- 输入与 metadata filter：`submitDocuments()` 支持文件/目录路径、带 `metadata` 的路径对象（目录展开 metadata 继承）与内存 `Uint8Array` 字节输入（`{ data, filename, mimeType?, metadata? }`；不提供 URL 下载，宿主自行下载）；`Document.userMetadata` 为扁平 `Record<string, string | number | boolean>`（严格校验）；`SearchFilters.metadata` 在 lexical/exact/dense/neighbor 通道做 AND 精确匹配（宿主可写入 tenant/ACL 等字段，SDK 本身不做授权判断）
- 入库任务：完全自动的内部 SQLite 持久任务层（`<dataDir>/ayaka.sqlite3` 的 `ingest_jobs` 表，schema v5）+ 首次 `submitDocuments()` 懒启动的进程内 worker；无需额外服务
- 文档版本与生命周期：同一 `sourcePath` 内容变化自动替换旧版本（`Document.version` 递增、旧 SQLite/FTS/向量/artifacts 清理），支持 `listDocuments/getDocument/deleteDocuments`；`Citation.source.version` 标注版本；公开 `Document` 仅暴露稳定视图（`id`/`version`/`sourcePath`/`sourceHash`/`filename`/`title`/`pageCount`/`parserVersion`/`createdAt`/`userMetadata`）
- Citation 回解：`getTable(tableId)` 返回完整 canonical 表格与 cells，`getMedia(documentId, assetName)` 安全读取图片 bytes/mime；`EvidenceItem.truncated` 标注投影/绑定/context 截断
- 检索性能与可取消：首次/新 `manifest.indexVersion` 做深度索引校验并缓存，同一版本后续 `search()` 不重复全库 hash 扫描/COUNT/`vectorStore.count()`；filters 下推到 lexical SQL、dense filter 与 neighbor 字段判定（不再全量物化 chunkIds）；`SearchOptions.signal` 可取消查询 embedding/rerank
- 向量修复：`repairIndex()` 持 `.ingest.lock` 校验 manifest/hashes/counts/index 兼容与 lexical projection（FTS 投影损坏时 fail fast 抛 `IndexNotReadyError(code="projection_missing")`，不读写向量库），再对账 `VectorStore.listPointRefs`（Qdrant scroll），删除孤儿点并分批重 embed/upsert 缺失点，返回 `IndexRepairReport`；不隐式重建 FTS/canonical，FTS 损坏需重新入库修复
- 索引状态：`status()` 返回精简摘要（`state`/`issues`/`dataDir`/`indexVersion`/`builtAt`/`counts`/`configuration`/`vectorStore`，不暴露内部 manifest）；`issues` 为 `{ code, message }[]`（稳定 `KBStatusIssueCode`：`manifest_missing`/`no_chunks`/`index_stale`/`projection_missing`/`vector_count_mismatch`/`vector_store_unavailable`），`message` 保持人类可读文案
- 分块与检索：按配置 `language` 使用显式 locale `Intl.Segmenter` 断句，chunk 文本与 `embeddingText` 切分/截断按 UTF-16 代理对安全（不产生 lone surrogate）；`embeddingText` 上下文不与正文重复，纯标题不生成 text chunk；同一逻辑表组（caption+section+表结构+header labels 相同的重复版本归并）的 `table_row` 在 topK hits 中最多 2 个（候选不足时按原顺序回填），小表（≤16 数据行）命中时 context 在 neighbor 预算内按 rank 顺序优先补齐同表剩余行；text/image neighbor 对 hits 及已选 neighbor 做规范化内容去重（标点/引号/空白差异视为重复），非小表 anchor 首轮按 rank 各取最多 1 个 neighbor 后再补第 2 个；`chunkingHash` 记录 segmentation 语义版本（当前 3）与 embedding surface 语义版本（当前 2），旧索引显式 `index_stale` 需重新入库
- 单 dataDir 单活实例：`Rag.open` 持有独占 `<dataDir>/.rag.lock`，冲突抛 `RagLockedError`；`deleteDocuments`、`repairIndex` 与入库共享 `<dataDir>/.ingest.lock` 写入串行化
- 无 LLM / 无生成 / 无 Tool 包装：`search()` 返回带 citation 的结构化 `SearchResult`（`CONTRACT_VERSION="5"`），宿主/Agent 自行决定展示或包装方式

## 用法

```ts
import { Rag } from "ayaka-rag";

const rag = await Rag.open({
  dataDir: "./kb",
  language: "en",
  embedding: {
    endpoint: "https://embedding.example.com/v1/embeddings",
    model: "bge-m3",
    // 可选：查询/文档前缀（默认 ""）与输入截断上限
    // queryPrefix: "query: ",
    // documentPrefix: "passage: ",
    // maxInputChars: 12000,
  },
  mineru: { baseUrl: "https://mineru.example.com" },
  qdrant: { url: "https://qdrant.example.com", collection: "ayaka_chunks" },
  // 可选：配置后默认启用 rerank；retrieval.rerank=false 可全局关闭
  rerank: {
    endpoint: "https://rerank.example.com/rerank",
    // model: "bge-reranker-v2",
    timeoutMs: 5000,
    maxCandidates: 64,
    maxTextChars: 4000,
  },
  retrieval: { topK: 10, maxContextChars: 14_000, rerank: true },
});

try {
  // 自动生成内部 job id；无需配置/启动 worker
  // 支持路径/目录、路径对象（metadata 应用于文件或继承到目录展开文件）及字节对象：
  //   [{ path: "docs/a.pdf", metadata: { tenant: "acme", public: true } },
  //    { data: uint8Array, filename: "note.pdf", mimeType: "application/pdf", metadata: { tenant: "acme" } }]
  const handle = await rag.submitDocuments(["docs/"], {
    // force: false,
  });

  const report = await handle.wait({
    timeoutMs: 60_000,
    onProgress: (progress) => console.log(progress.stage, progress.percent),
  });
  console.log(report.total, report.ingested, report.skipped, report.failed);

  const abortController = new AbortController();
  const result = await rag.search("what is the refund policy?", {
    topK: 5,
    // 可选 metadata 精确过滤（每个 key/value AND 匹配，可与 documentIds/pages/chunkTypes 组合）：
    // filters: { metadata: { tenant: "acme", public: true } },
    // 每查询可关闭 rerank（false）或显式要求（true；未配置/全局禁用会抛 InvalidArgumentError）
    // rerank: false,
    // 可选轻量观测回调：每阶段完成时收到最小事件；回调抛错被隔离，不影响搜索
    onTrace: (event) => {
      if (event.status === "error") console.warn(event.stage, event.code);
    },
    // 可选取消：abort 会取消慢 embedding/rerank 请求（EmbeddingError/RerankError code="aborted"）
    signal: abortController.signal,
  });
  console.log(result.hits, result.context);

  // 文档版本/生命周期与 citation 回解
  const documents = await rag.listDocuments();
  const doc = documents[0] === undefined ? null : await rag.getDocument(documents[0].id);
  const firstHit = result.hits[0];
  const tableId = firstHit?.citation.locator.tableId;
  const table = tableId === undefined ? null : await rag.getTable(tableId);
  const mediaRef = firstHit?.citation.media?.[0];
  const media =
    firstHit === undefined || mediaRef?.assetName === undefined
      ? null
      : await rag.getMedia(firstHit.citation.documentId, mediaRef.assetName);
  const deleted = await rag.deleteDocuments({ paths: ["docs/old.pdf"] });
  // 搜索报 vector_count_mismatch 时可按向量投影对账修复（删孤儿/补缺失点）
  const repair = await rag.repairIndex();
  console.log(doc?.version, table, media, deleted, repair);
} finally {
  // 显式优雅关闭：等待当前 active job 与在途 search/status/deleteDocuments/repairIndex 完成、释放实例锁与本地资源
  await rag.close();
}
```

`Rag.open` 只做本地打开/校验（配置、SQLite 迁移、adapter 构造与 `.rag.lock` 获取），不联网、不启动 worker、不创建定时器。首次 `submitDocuments()` 才会懒启动内部 worker 并持久化任务；用户只需调用 `submitDocuments()` 与 `JobHandle.wait()/snapshot()/cancel()/retry()`，无需也不能显式管理 worker。任务自动 ID 形如 `job-<uuid>`；`submitDocuments(inputs, opts?)` 接受字符串/路径对象/字节对象或它们的混合数组，选项仅 `force?: boolean`，不接受自定义任务 ID。字节输入在提交时原子 staging 到 `<dataDir>/cache/submissions/<uuid>/<sanitizedFilename>`，逻辑 `sourcePath` 为 `memory:<filename>`（同 filename 再次提交视为同一逻辑文档更新；同批重复 filename 会被拒绝）；仅当 job 的 `completed` 状态成功持久化后（包括 per-file 失败/unsupported 的 completed 报告）统一清理 staging；若完成持久化前 lease/owner 已丢失或被重排则不清理，job 级失败/取消也保留 staging 以便 `retry()`，重试成功持久化后再清理。`Document.userMetadata` 持久化在 schema v5 的 `documents.user_metadata_json`（v4 引入）；用户应该把访问控制键值放入 metadata，不要放密钥。

`Citation.source.uri` 与 `Document.sourcePath` 相同：路径/目录输入为 `path.resolve()` 后的绝对路径，字节输入为 `memory:<filename>`，绝不暴露物理 staging 路径。`uri` 是本地来源标识而非保证可对外分享的 URL/匿名 ID；若宿主会把 citation 暴露给终端用户，请自行脱敏/映射或使用字节输入 `memory:<filename>` 以不泄露本机绝对路径；移动 `dataDir` 不会重写已存路径（`deleteDocuments({ paths })` 与同路径版本更新按 `sourcePath` 匹配）。

`Rag.close()` 幂等地拒绝新调用（`AyakaRagError(code="closed")`）、停止认领新任务、等待 active job 完成/落盘、拒绝等待中的 `wait()` 为 `JobError(code="queue_closed")`、等待在途 `search()`/`status()`/`deleteDocuments()`/`repairIndex()` 排空，随后关闭内部队列/adapters/SQLite 并释放 `.rag.lock`。宿主负责在 `SIGINT`/`SIGTERM` 时显式调用 `rag.close()`；库不注册进程退出自动钩子，也不提供 force 关闭。关闭后调用 `Rag` 或 `JobHandle` 方法会抛 `AyakaRagError(code="closed")`。长时间 search 建议传 `SearchOptions.signal` 以便取消。

同一 `dataDir` 同时只允许一个存活的 `Rag` 实例：第二次 `Rag.open` fail fast 抛 `RagLockedError(code="rag_locked", owner?)`；`rag.close()` 后释放锁并可重新打开。同主机死 PID 的残留锁可回收；异主机或损坏锁拒绝抢占。引擎/删除/修复写锁 `<dataDir>/.ingest.lock` 独立保留。详见 [docs/user/queue.md](docs/user/queue.md) 与 [docs/user/documents.md](docs/user/documents.md)。

## 注入 adapters（测试 / 自定义运行时）

Adapter 实例作为 `Rag.open` 的第二个参数传入（不在 `RagConfig` 中）。注入时对应 `mineru`/`qdrant` 配置必须省略；注入 adapter 的所有权在成功 open 后转移给 `Rag`，由 `rag.close()` 关闭。SPI 类型通过包内子路径 `ayaka-rag/adapters` 导入（`Parser`、`ParserSource`、`SourceRef`、`ParseContext`、`ParseResult`、`Page`、`Block`、`ImageAsset`，以及 `VectorStore`、`CollectionSpec`、`VectorPayload`、`VectorRecord`、`VectorFilters`、`VectorQuery`、`VectorHit`、`VectorPointRef`）。`VectorStore.upsert(records, options?: { wait?: boolean })` 的 `wait` 缺省为 `true`；自定义实现可忽略该可选参数，默认 Qdrant adapter 仅在入库中间批传 `wait:false`、最后一批传 `wait:true` 以保证入库完成后立即可检索。

```ts
import { Rag } from "ayaka-rag";
import type { Parser, VectorStore } from "ayaka-rag/adapters";

const parser: Parser = createMyParser();
const vectorStore: VectorStore = createMyVectorStore();

const rag = await Rag.open(
  {
    dataDir: "./kb",
    embedding: { endpoint: "https://embedding.example.com/v1/embeddings", model: "bge-m3" },
  },
  { parser, vectorStore },
);
```

## 配置边界

`RagConfig` 只包含 RAG 参数：`dataDir`、`language`、`embedding`（`endpoint`/`model` 必需；可选 `apiKey`/`apiKeyEnv`、`batchSize`、`timeoutMs`、`normalize`、`maxInputChars`、`queryPrefix`、`documentPrefix`，前缀默认 `""` 且保留原样）、`mineru`、`qdrant`、`rerank`（`endpoint` 必需为合法 http/https URL；`apiKey`/`apiKeyEnv` 互斥；可选 `model` 非空 trim string；`timeoutMs` 默认 5000；`maxCandidates` 默认 64，范围 1..100；`maxTextChars` 默认 4000）、`retrieval`（`topK` / `maxContextChars` / `rerank`）与 `ingest`（仅 `parseConcurrency` / `upsertBatchSize`）。`retrieval.rerank` 有 rerank 配置时默认 true，否则 false；未配置 `rerank` 却设置 `retrieval.rerank: true` 会在 `Rag.open` 前抛 `ConfigError(code="invalid_config")`，不创建数据目录/锁/数据库。未知配置字段（包括已移除的队列/外部服务/worker 配置等）会被严格拒绝并抛 `ConfigError(code="invalid_config")`。内部队列使用固定默认参数（attempts / backoff / lease / stalled / retention / poll 间隔），不作为公开配置项暴露。

公开面收口（contract v5）：根入口 `ayaka-rag` 只导出策展 SDK API 与公共契约类型；`Chunk`/`Page`/`Block`/`ImageAsset`/`IndexManifest`/`IndexProjectionInfo`/`RetrievedChunk`/`IngestEvent`/`AddDocumentsOptions` 与 SPI 类型（`Parser*`/`VectorStore*` 等）不再从根入口导出，SPI 类型迁到子路径 `ayaka-rag/adapters`。公开 `Document` 不再包含 `parserFingerprint`/`normalizerVersion`/`metadata`；`EvidenceItem.chunkType` 类型为 `ChunkType`、`EvidenceItem.scores`（含 `scores.channels`）必填；`Citation.source` 的 `uri`/`filename`/`contentHash`/`version` 必填、`parserVersion` 可选；`SearchOptions.onTrace` 支持同步或异步回调；`KBStatus` 移除完整内部 manifest，改为 `builtAt` + 扩展 `configuration`（`embedding.model`/`dimension`/`normalize`/`maxInputChars`/`queryPrefix`/`documentPrefix`）等稳定摘要。`Table`/`TableCell` 保留既有 canonical 字段。`JobHandle` 只能由 `submitDocuments()` 返回，外部直接 `new JobHandle(...)` 运行时抛 `InvalidArgumentError`（TypeScript 也无法构造）；`Rag.open(config, deps?)` 只接受两个参数，运行时第三参数被忽略。`SearchFilters.chunkTypes`/`excludeChunkTypes` 类型为 `ChunkType[]`，运行期只接受 `text`、`table_row`、`table_cell`、`table_schema`、`image`，未知值抛 `InvalidArgumentError`。

Rerank 启用时若 HTTP 408/429/5xx、超时或网络错误经有界重试（最多 2 次重试）后仍失败，或响应非法，会直接抛出公开导出的 `RerankError`（含 `code`/`retryable`/`status?`/`attempts`），不返回降级结果；`search` 的 `onTrace`（若提供）会在抛出前收到 `stage: "rerank", status: "error"` 事件。`SearchResult`/`KBStatus` 不包含 `trace`/`derived`/`projectionStats`/`rerankFallback`/`fallbacks` 字段。`KBStatus.issues` 是 `{ code, message }[]`（`KBStatusIssueCode` 稳定分类，`message` 保持不变）；`CONTRACT_VERSION="5"`。旧索引（缺少/不匹配 `manifest.projections`、旧 `chunkingHash`（含 segmentation 3 / embedding surface 2 语义版本变更）、或 embedding 的 `maxInputChars`/`queryPrefix`/`documentPrefix` 与 manifest 不一致；旧 manifest 缺这些字段按 `maxInputChars=12000` 与空前缀解释）会显式 `IndexNotReadyError(index_stale)`，需要重新入库；同逻辑表组（caption+section+表结构+header labels 归并跨版本表）`table_row` 在 topK hits 中最多 2 个（不足时按原候选相对顺序回填）；SQLite schema 为 v5（旧 v0/v1/v2/v3/v4 库打开时自动事务迁移：v4 增加 `documents.version`/`documents.user_metadata_json` 默认值，v5 增加增量维护所需的投影/摘要状态与索引并在迁移事务内重建词法投影、更新 manifest 内部哈希与 `indexVersion`，无需重新 ingest/重新 embedding；`user_version > 5` fail fast `StorageError(schema_mismatch)`）。

文档版本/删除/回解/修复语义见 [docs/user/documents.md](docs/user/documents.md)：同 `sourcePath` 内容变化生成新 `documentId` 并 `version+1`，旧版本 chunks/向量/artifacts 自动清理；同 `sourcePath` 同内容仅 metadata 变化时更新 `Document.userMetadata`、保持 `documentId`/`version` 不变；字节输入的逻辑 `sourcePath` 为 `memory:<filename>`（建议文件名区分逻辑文档）；同内容不同路径沿用 `sourceHash` 去重；`deleteDocuments` 逐项报告 missing、持有 `.ingest.lock` 并清理 SQLite/FTS/manifest/Qdrant/artifacts；`getMedia` 只读取 canonical asset 目录并拒绝路径穿越，按扩展名返回 png/jpeg/webp/bmp MIME；`repairIndex()` 持有 `.ingest.lock`，在 manifest/hashes/counts/index 兼容校验后、访问向量库前校验 lexical projection（损坏抛 `IndexNotReadyError(code="projection_missing")`），随后删除孤儿向量点、分批重 embed/upsert 缺失点并返回 `IndexRepairReport`。检索 filters 下推（含 `metadata` 过滤）、索引校验缓存、`SearchOptions.signal` 与 close 排空见 [docs/user/retrieval.md](docs/user/retrieval.md)；入库输入/staging 与任务数据见 [docs/user/queue.md](docs/user/queue.md)。

## CI/CD

- `.github/workflows/ci.yml` 是 `push main`、PR、手动触发的权威门禁：Node `22.x` + `24.x` 矩阵，frozen pnpm install → typecheck → lint → tests → build → package 验证。
- `.github/workflows/release.yml` 在 `v*` tag 触发（`workflow_dispatch` 为 dry-run）：完整验证、`pnpm pack` 上传 tarball artifact 并创建附带 tarball 的 GitHub Release；暂未启用 npm publish。
- `./scripts/check.sh` 只是本地便捷入口，不替代 CI。

## Scripts

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm test
pnpm build
pnpm verify:package
./scripts/check.sh

# 本地 fixture 微基准（无外部服务；输出 JSON，可选 --out <file>）
pnpm build && node scripts/benchmark.mjs

# 可选 gated 集成测试（真实 MinerU / Qdrant / embedding 服务可用时）
AYAKA_INTEGRATION=1 pnpm test:integration
```

运行时：Node `>=22.12.0`，pnpm `10.26.1`；运行时依赖 8 项（`better-sqlite3`、`@qdrant/js-client-rest`、`cheerio`、`marked`、`uuid`、`p-retry`、`p-map`、`zod`），无 LLM/Agent 框架依赖。

## 文档

- 架构概览：`docs/ARCHITECTURE.md`
- 用户文档：`docs/user/queue.md`、`docs/user/documents.md`、`docs/user/retrieval.md`

## License

MIT
