# ayaka-rag Architecture

- 更新：2026-12-27（Slice 1d：统一内部 logging/错误 helper，拆分 engine/MinerU/normalizer 大文件，收敛内部-only export，开启 noUnusedLocals/noUnusedParameters；公共 API/行为不变）
- 范围：Slice 1a（检索核心）+ Slice 1b（SQLite schema v2 与自动入库）+ Slice 1c（SDK 收口/减法）+ Slice 1d（内部清理/模块拆分）；Slice 2 及之后见 §7
- 相关文档：`docs/dev/design/sdk-design.md`（总体设计与薄入口约束）、`docs/dev/design/slice1a-minimal-rag.md`（历史）、`docs/dev/design/ingest-queue.md`（当前入库模块设计）、`docs/dev/design/slice1b-ingest-queue.md`（历史）、`docs/dev/error-model.md`、`docs/dev/testing.md`、`docs/dev/decisions/`

## 1. 定位

`ayaka-rag` 是一个 evidence-first、纯检索、无 LLM 的轻量可嵌入 TypeScript RAG SDK（Node.js 22.12+，ESM）。核心负责：把文档解析为 canonical evidence、持久化到 SQLite、构建 FTS5 word BM25 与 Qdrant dense 可重建投影、执行规则查询/融合/预算上下文选择，并返回带稳定 citation 锚点的结构化 `SearchResult`。核心不生成答案，不提供 Tool/MCP/HTTP/CLI/独立服务包装；宿主/Agent 自行使用或包装结果。

公开 API 只有 RAG 概念：`Rag.open/submitDocuments/search/status/close` 与 `JobHandle`（`id/snapshot/wait/cancel/retry`）。用户只配置 RAG 参数（`dataDir/language/embedding/mineru/qdrant/retrieval/ingest`），不配置/不调用 worker、队列 driver、外部服务或自定义任务 ID。入库持久化由内部单一 SQLite `ingest_jobs` 表（`<dataDir>/ayaka.sqlite3`，`SCHEMA_VERSION=2`）与完全自动的内部 in-process worker 完成：`Rag.open` 不联网、不启动 worker；首次 `submitDocuments()` 懒启动；`Rag.close()` 优雅关闭。公开 API **不提供 `Rag.addDocuments`**。

## 2. 分层与模块

```text
src/index.ts                  公共导出：Rag、JobHandle、错误类（含 RagLockedError/JobError/IngestLockedError/IngestCancelledError）、CONTRACT_VERSION、配置/模型/解析器/向量库类型；不导出内部实现/worker/队列配置
src/client.ts                 Rag 薄门面：open/submitDocuments/search/status/close；实例锁装配与生命周期；内部 openRagInternal（不进 index）供测试注入时间覆盖
src/config.ts                 严格 RagConfig 校验（RAG 参数；拒绝未知字段，包括已移除的队列/外部服务/worker 配置）；默认值、secret 解析、deps 注入校验；内部固定 ResolvedQueueConfig
src/models.ts                 canonical/evidence/citation/ingest/status/Job/Search 类型与 ID/hash 工具；JobState 仅 waiting/delayed/active/completed/failed/unknown；SubmitDocumentsOptions{force?}
src/errors.ts                 AyakaRagError 层次（Config/InvalidArgument/IndexNotReady/Parser/Embedding/VectorStore/Storage/Job/RagLocked/IngestLocked/IngestCancelled）
src/logging.ts               统一内部 logging/错误 helper：clipText/errorMessage/sanitizeErrorMessage/redactSecrets、LogEntry/LogSink、默认 stderr 单行 logger、notifyErrorSafely（零第三方日志库，不进公共 index）
src/resources.ts              包内语言/停用词资源加载与元数据校验（resources/）

queue/                        内部实现（不导出到公共 index）
  constants.ts                INGEST_JOB_NAME/VERSION、取消前缀、默认取消原因、stalled reason
  job-data.ts                 job data zod schema {version:1,paths,force}、submit/wait 选项校验、autoJobId()
  progress.ts                 IngestEvent→JobProgress、progress/report 解析守卫、job 错误消息格式
  worker-core.ts              内部 executeIngestJob：job 校验/进度/引擎调用/错误分类/取消前缀（不依赖存储/网络）
  sqlite-store.ts             ingest_jobs 行映射与 BEGIN IMMEDIATE 事务状态机（enqueue/claim/lease/progress/complete/fail/cancel/retry/stalled/retention）
  sqlite-backend.ts           唯一具体内部队列实现 + 私有自动 worker loop（ensureWorkerStarted/claim/stalled/heartbeat/cancel/本地 wait 事件/优雅 close）；可选内部 LogSink（默认 stderr，scope=queue）
  job-handle.ts               公开 JobHandle：id/snapshot/wait/cancel/retry；无 queueName

storage/
  sqlite.ts                   better-sqlite3 打开、WAL/PRAGMA、事务封装、FTS 投影重建、canonicalJson
  migrations.ts               内嵌 TS 迁移 {version, sql}[] + PRAGMA user_version（SCHEMA_VERSION=2：v1 canonical + v2 ingest_jobs）
  rows.ts / manifest.ts / index-compat.ts
  evidence-store.ts           canonical CRUD、过滤、hash、commitDocument 原子提交编排
  artifacts.ts                source/asset 原子文件写入、parse cache 目录（readonly dataDir）
  file-lock.ts                共享独占文件锁协议：temp+link 原子创建、{token,pid,hostname,owner,acquiredAt}、同主机死 PID 回收、异主机/损坏拒绝、token 校验释放
  write-lock.ts               IngestWriteLock：<dataDir>/.ingest.lock 引擎跨进程写锁（冲突 IngestLockedError）
  instance-lock.ts            RagInstanceLock：<dataDir>/.rag.lock 单 Rag 实例锁（冲突 RagLockedError）

ingestion/
  paths.ts                    共享路径输入校验（从 engine 迁出）
  parsers/types.ts            Parser 接口
  parsers/mineru/             MinerUAdapter 模块目录（内部入口 index.ts）
    constants.ts              重试/超时常量、支持扩展名/MIME 集合、必需输出名、终态集合
    protocol.ts               abort/sleep/race、MIME/扩展名、upload/task/poll 响应解析、任务失败描述、HTTP 状态与错误文本 helper
    outputs.ts                output 字节解码/解压/JSON 解析/parseOutputs
    cache.ts                  raw cache 文件名/元数据/读写（保持既有磁盘格式与校验语义）
    adapter.ts                MinerUAdapterOptions + MinerUAdapter：HTTP upload/task/poll/download、p-retry、错误翻译
    index.ts                  仅目录入口：re-export MinerUAdapter/MinerUAdapterOptions
  normalizer/                 MinerU structured_content/middle_json → canonical 模块目录（内部入口 index.ts）
    types.ts                  NormalizeParsedInput/NormalizedDocument
    text.ts                   文本抽取/notes/page/bbox/level/block type/title helpers
    tables.ts                 表格候选/HTML/Markdown/resolveTable/gridToText
    images.ts                 base64/data-uri/MIME/图片资产抽取
    normalize.ts              normalizeParsed 主流程
    index.ts                  仅目录入口：re-export normalizeParsed/NORMALIZER_VERSION/types
  tables.ts                   HTML/Markdown 表格 → 网格
  discovery.ts                路径发现：MIME/扩展名映射、SourceRef、目录遍历/去重/排序、discoverEntries
  document.ts                 stripFinalExtension/pageRange/buildDocument/buildVectorRecords
  embedding-vectors.ts        validateEmbeddingVectors（批数量/非空/有限值/维度一致性校验）
  engine.ts                   IngestionEngine（内部）：波次编排/单文档 streaming embed+upsert/进度/取消/清理/写锁

indexing/
  chunking.ts                 CHUNKING_CONFIG/chunkBlocks/getChunkingHash（内部 export，不进公共 index）
  lexical.ts / embeddings.ts / vectorstores/{types,qdrant}.ts
text/ lexical-tokens.ts / normalize.ts / identifiers.ts
query/rules.ts
retrieval/ fusion.ts / context.ts / pipeline.ts
resources/ languages/{en,zh}.json + stopwords/{en,zh}.json + THIRD_PARTY_NOTICES.md
```

依赖方向：`client` → `{config, queue/sqlite-backend, storage/instance-lock, queue/job-handle, ingestion, retrieval, storage, indexing}`；`queue/sqlite-backend` → `{queue/sqlite-store, queue/worker-core, storage/sqlite, logging}` → `ingestion/engine`；`queue/job-handle` → `queue/sqlite-backend`；`ingestion/engine` → `{discovery, document, embedding-vectors, indexing/chunking, storage, parser, logging}`；`discovery`/`document`/`embedding-vectors` 不反向依赖 engine；`parsers/mineru/**` → `{protocol, outputs, cache, constants, normalizer, logging}`；`normalizer/**` → `{tables, models, errors}`；`storage/file-lock` 不依赖 queue/ingestion/retrieval；`write-lock`/`instance-lock` 只依赖 `file-lock`/errors；`storage` 不依赖网络/parser/embedding；`logging`/`models`/`errors`/`constants` 无业务依赖；`indexing/chunking` 仅额外依赖 `storage/sqlite` 的 `canonicalJson` 计算 chunking hash；核心不 import Qdrant SDK 类型（只在 `vectorstores/qdrant.ts` adapter 内）。`src/queue/` 只有单一 SQLite 实现，不存在可选队列 adapter 接口/服务包装层；`src/queue/` 不再有独立 logging 模块。

## 3. 事实源与投影

- **SQLite（`<dataDir>/ayaka.sqlite3`，WAL）是唯一事实源**：`documents/pages/blocks/tables/table_cells/chunks` + `index_manifest` + `lexical_projection_meta`，以及内部任务表 `ingest_jobs`（任务行是协调/状态，不是 evidence）。文件 artifacts 在 `<dataDir>` 下。
- **Schema 版本**：`PRAGMA user_version` 记录版本（当前 `SCHEMA_VERSION=2`），打开时由 `storage/migrations.ts` 在事务中按序迁移；v1 为原 canonical/FTS/manifest schema，v2 追加 `ingest_jobs` 与索引 `idx_ingest_jobs_ready(state, run_at, seq)`、`idx_ingest_jobs_retention(state, seq)`。数据库版本高于代码支持版本时 fail fast 抛 `StorageError(code="schema_mismatch")`，不自动降级；v0 库经 v1 `IF NOT EXISTS` 幂等升级，v1 库只执行 v2 且保留 canonical 数据。Slice 1c 不改变 schema。
- **可重建投影**：`chunks_fts_word`（FTS5 word BM25）、Qdrant dense collection（payload 仅轻量元数据，正文从 SQLite 读取）。
- `commitDocument` 在单个 SQLite 事务内写入文档/块/表/单元格/chunks、重建 FTS 投影与 meta、更新 manifest（`indexVersion`），保证搜索不会看到半提交文档；写入前通过 `storage/index-compat.ts` 校验已有 manifest 与当前 embedding/vectorStore/chunking/lexical 配置一致，不一致显式 `IndexNotReadyError(index_stale)`。
- Qdrant 使用内容寻址 point ID `uuidv5(namespace, "${documentId}:${chunkId}:${vectorHash}")`，其中 `vectorHash = sha256(chunk.embeddingText)`（覆盖 title/sectionPath/text 的 dense 输入），payload 带 `vector_hash`；任意 upsert 批次或 SQLite commit 失败时 engine 删除本次已成功 upsert 的新点，旧 canonical/旧向量点保持可读；成功后删除旧内容点，失败显式抛 `VectorStoreError(code="cleanup_failed")`。Dense hit 若指向 canonical 缺失的 chunk 抛 `IndexNotReadyError(index_stale)`；`vector_hash` 与 canonical `sha256(embeddingText)` 不匹配的孤儿点被忽略。
- **锁文件不是事实源**：`<dataDir>/.rag.lock` 只保证同 dataDir 单活 `Rag` 实例；`<dataDir>/.ingest.lock` 只保证单主机单写入者；死 PID 同主机残留可回收，异主机/损坏拒绝。不实现跨 SQLite/Qdrant 分布式事务/双版本蓝绿/自动重建命令。

## 4. 数据流

**打开与入库（完全自动）**：

```text
Rag.open(config, deps?)                         // 严格配置校验；不联网；不启动 worker/timer
  → acquire <dataDir>/.rag.lock (冲突 RagLockedError)
  → open/migrate <dataDir>/ayaka.sqlite3 (schema v2)
  → 构造 adapters/engine/pipeline/内部 SqliteQueueBackend（尚无 worker/timer）
Rag.submitDocuments(paths, {force?})
  → 路径/选项校验 + path.resolve；索引兼容性预检（不兼容 IndexNotReadyError(index_stale) 不入队）
  → internal queue.ensureWorkerStarted()（首次懒启动/幂等；stalled 扫描 + 定时器 + 循环）
  → enqueue ingest_jobs 行（自动 id job-<uuid>，state=waiting，data_json={version:1,paths,force}）
  → 返回 JobHandle
内部 worker loop（用户不可见/不可控）
  → claimNextJob（BEGIN IMMEDIATE：先回收过期 lease；有有效 active 则等待；按 run_at/seq 认领）
  → 持 <dataDir>/.ingest.lock → executeIngestJob → IngestEngine.addDocuments
      → 发现/去重 → 波次 p-map 并发解析（parseConcurrency） → 单文档分批 embed/upsert（embedding.batchSize / upsertBatchSize 交错）
      → ensureCollection 一次 → commitDocument（SQLite 单事务 + FTS + manifest）→ 清理旧向量点
      → 进度写 ingest_jobs.progress_json + 本地事件唤醒
  → 终态落盘（completed/failed/cancelled、attempts/backoff/failedReason）→ JobHandle.wait 返回 IngestReport 或 JobError
JobHandle.wait({timeoutMs?, onProgress?})        // 本地事件唤醒 + pollIntervalMs 轮询；超时不取消 job
Rag.search(query, opts?)                        // 既有 RetrievalPipeline（不变）
Rag.close()                                     // 幂等：拒绝 pending wait(queue_closed) → 停认领/等 active job 落盘 → 关闭 adapters/SQLite → 释放 .rag.lock
```

**查询**：`Rag.search` → 参数校验 → 索引就绪校验（manifest/hash/共享 index-compat/投影/count）→ `analyzeQuery` → 先发起 query embedding HTTP 请求，等待期间同步执行 lexical OR 搜索与可选 exact 短语搜索 → await embedding 并校验维度 → Qdrant dense 搜索（依赖 query vector，保持串行）→ RRF → materialize canonical chunks → `buildContext` → `SearchResult{contractVersion:"1", query, indexVersion, hits, context}`。`exact_lexical` 使用 `prepareLexicalText` token 连续序列的 FTS phrase 匹配（不做 stopword 过滤），避免只共享单个 token 的误命中；无 LLM/Generation/Tool 包装。

**单写者 / 取消 / 恢复**：

- 单写者三层：同 dataDir 单存活 `Rag` 实例锁 `.rag.lock`；SQLite `claimNextJob` 事务内“回收过期 active + 检查有效 active==0 + 认领一个”（队列级单 active）；`IngestEngine.addDocuments` 每次持有 `<dataDir>/.ingest.lock` 跨进程文件锁（同主机死 PID 回收、活 PID/异主机/损坏锁抛 `IngestLockedError`，worker 视为可重试错误，直接调用 fail fast）。仅支持单主机、单 `dataDir`、单存活 `Rag` 实例（同一 dataDir 多实例并发 open 抛 `RagLockedError`）。
- 取消（协作式）：`JobHandle.cancel(reason?)` 对 `waiting`/`delayed` 置 `failed+cancelled` 行并保留可 `retry()`（返回 `"removed"`）；对 `active` 写行内 `cancelled/cancel_reason` 并本地事件唤醒 + `cancelPollIntervalMs` 轮询（返回 `"requested"`）；worker 通过 `AbortController` 通知引擎在边界停止、清理本次新 upsert 的向量点、不提交半成品；取消终态不重试，`wait()`/`snapshot()` 用取消前缀与 `cancelled` 统一识别。完成与取消竞态以完成为先。
- 恢复：内部 worker 启动时、周期 `stalledIntervalMs` 及 `claimNextJob` 事务内扫描过期 lease（`stalled_count+1`，超过 `maxStalledCount` → failed，否则回 waiting）；重试/重放依赖 sourceHash 去重、MinerU parse cache、确定性 ID/内容寻址点与 SQLite 单事务提交保持幂等；`JobHandle.retry()` 可重放 `failed`（含取消/stalled 超限）job，仅对存活实例有效。
- 重开：关闭后释放 `.rag.lock`；重开 `Rag.open` 不启动 worker，未完成 `waiting`/`delayed` 行保留下一次 `submitDocuments()` 触发内部 worker 时消费；旧 `JobHandle` 失效，无公开任务 ID 查询/跨重启取回/重试。
- 优雅关闭：`Rag.close()` 幂等，停止认领新 job 并等待当前 active job 完成/失败落盘（无 force 关闭）；拒绝 pending wait 为 `queue_closed`；随后关闭 adapters/DB 并释放 `.rag.lock`；不注册进程退出自动钩子，宿主显式调用（如 SIGINT/SIGTERM）。

## 5. 不变量

1. `embedding` 配置必需且使用完整 `endpoint`（http/https URL）；`RagConfig` strict：未知配置字段（含队列/外部服务/worker 字段）→ `ConfigError(invalid_config)`；`Rag.open` 不联网、不启动 worker/timer，仅本地校验/锁/SQLite/adapters；注入 adapter 只在成功 open 后归 `Rag` 所有并由 `close()` 关闭，open 失败只清理内部创建资源并释放 `.rag.lock`。
2. 同一 `dataDir` 同时仅一个存活 `Rag` 实例；冲突 `RagLockedError(code="rag_locked", owner?)`；close 后释放可重开；同主机死 PID 残留锁可回收；异主机/损坏拒绝不抢占。
3. 搜索不隐式重建；索引缺失/过期抛 `IndexNotReadyError`；Qdrant 不可用抛 `VectorStoreError`；`status()` 在空库且 vector store 不可用时返回 `not_ready`。
4. canonical citation 只来自 SQLite 真实记录；`hits`/`context` 携带完整 `citation`、`content`、`rank`、`scores`。`SearchResult`/`EvidenceItem`/`Citation` 字段与检索排序/ContextBuilder/RRF 语义在 Slice 1c 保持不变。
5. 入库公开入口只有 `submitDocuments` + `JobHandle`；无 `addDocuments`、无公开 worker API/配置、无公开自定义任务 ID、无 `asTool`、无 LLM/Agent/Generation 依赖；`AddDocumentsOptions` 不公开导出，公开进度为 `JobProgress`。
6. 内部队列只有一个 SQLite 实现与固定默认参数（attempts 3、backoff 1000ms、lock 30000ms、stalled 30000ms、maxStalledCount 1、keepCompleted/keepFailed 1000、poll/cancelPoll 500ms）；不暴露 queue/worker 配置；`SCHEMA_VERSION=2` 与 `ingest_jobs` 表不变；job data 只含绝对路径/`force`/版本号，不含密钥/文件内容/环境变量；日志截断 ≤500。
7. 后台队列/worker 错误走 `src/logging.ts` 默认 stderr 单行日志（`[ayaka-rag queue] ...`，截断 ≤500；支持内部可选 `LogSink` 注入）；不提供公开 `onError`/logger 配置；job 失败经 `JobHandle.wait()`/`snapshot()` 暴露，不静默吞错/不静默 fallback。
8. Slice 1a 仍只索引文本 block chunk；表格仅 canonical 存储（`Table/TableCell`），不 chunk/索引/查询（Slice 2）。
9. 语言差异只在 `resources/`；运行时不读取数据集/gold/questionType/领域词；stopwords 来自 stopwords-iso（MIT）并保留来源/许可/NOTICE；CJK 查询 stopword 过滤只影响 query 侧，文档 bigram 投影不变。
10. 运行时依赖精确 8 项：`better-sqlite3`、`@qdrant/js-client-rest`、`cheerio`、`marked`、`uuid`、`p-retry`、`p-map`、`zod`；`package.json` 无 `bin`，无 CLI；不造插件注册表/框架适配/第三方队列库/迁移框架。

## 6. 错误与安全摘要

- 完整错误模型见 `docs/dev/error-model.md`；队列语义见 `docs/dev/design/ingest-queue.md` 与 `docs/user/queue.md`。
- 关键错误：`ConfigError(invalid_config/missing_embedding/missing_secret/...)`、`InvalidArgumentError`、`IndexNotReadyError`、`ParserError`/`EmbeddingError`/`VectorStoreError`（带 `retryable`）、`StorageError`、`JobError(queue_error/queue_closed/job_failed/job_cancelled/wait_timeout/job_not_found)`、`RagLockedError(rag_locked)`、`IngestLockedError(ingest_locked)`、`IngestCancelledError(cancelled)`、`AyakaRagError(closed)`。
- fail fast：非法配置/参数/锁冲突/关闭后调用直接抛错；不静默 fallback 到其他 parser/embedding/vector store/队列实现或返回空结果掩盖基础设施故障；日志/错误/report/job data 不写入 API key、Authorization 或敏感响应体；消息截断 ≤500。

## 7. 当前范围与后续

已实现（Slice 1a + 1b + 1c + 1d）：canonical evidence/citation/search 基础设施与 evidence-first 检索；内部 SQLite `ingest_jobs`（schema v2、lease/stalled/retry/backoff/取消/retention/单 active）、完全自动 in-process worker（首次 `submitDocuments()` 懒启动）、`JobHandle`、引擎波次与 streaming embed/upsert、`IngestEngine` 写锁、单 dataDir 实例锁与 `RagLockedError`、显式优雅关闭、文档/ADR/测试/打包守卫。未实现/后续：
- Slice 2：table_row/cell/schema 投影、decomposition、table math、negative evidence、page/neighbor expansion、rerank/structured 路由；Slice 3：多模态 binding 文本投影、rerank 默认化/集成；后续可选：开源 parser adapter、其他 VectorStore、MCP/HTTP/框架适配（宿主侧）。
- 持久 embedding 缓存、吞吐/延迟/内存基准脚本、Prometheus/OTel 指标、每文件子 job/优先级/限流/调度器、多主机共享 `dataDir`/分布式锁、独立 worker/服务化/CLI（若未来需要按新部署形态重新设计）。
- Schema 变更必须追加新的内嵌 migration；旧 schema 版本回滚/升级注意见 `docs/user/queue.md`。
