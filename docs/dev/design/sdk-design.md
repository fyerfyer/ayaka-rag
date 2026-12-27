# Design — ayaka-rag SDK 总体设计与薄入口约束

- 日期：2026-12-27
- 状态：current（与 `docs/dev/architecture.md` 配套的总体设计；实现范围见 §10）
- 关联：`docs/dev/architecture.md`、`docs/dev/design/ingest-queue.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`、`docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md`、`docs/dev/decisions/2026-12-27-logging-and-module-layout.md`
- 用户文档：`README.md`、`docs/user/queue.md`

## 1. 一句话定位

ayaka-rag 是一个 **evidence-first、纯检索、无 LLM 的轻量可嵌入 TypeScript RAG SDK**：宿主应用通过少量 RAG API 完成文档入库、索引与检索，拿到带稳定 citation 锚点的结构化 `SearchResult`；不绑定 Agent 框架、不做答案生成、不做独立服务。

核心价值来自消融验证的 RAG 语义（canonical evidence、hybrid dense+lexical、精确标识符、RRF、预算上下文、citation 契约、可靠入库），而不是队列平台或运维基础设施。

## 2. 设计原则

1. **库优先（SDK-first）**
   - 不提供独立服务、HTTP API、CLI/`bin`、Docker 产品化、多租户/RBAC。
   - Tool/MCP/HTTP/Agent 适配由宿主或后续独立适配层负责；核心只返回结构化 `SearchResult`。
   - 用户只配置 RAG 参数；不暴露队列 driver、worker 生命周期、队列调参、自定义任务 ID、logger 框架配置。
2. **薄入口（Thin Entry）**
   - `src/index.ts` 只做公共导出，不放实现、业务分支、默认值或副作用。
   - `src/client.ts` 只是装配与生命周期门面：配置校验委托 `config`、adapter/存储构造、`Rag` 五个公开方法（`open/submitDocuments/search/status/close`）的参数预检与转发、实例锁与 `close` 顺序；不实现解析/分块/检索/队列状态机/日志格式。
   - 业务逻辑一律下沉到职责模块（`ingestion/**`、`indexing/**`、`retrieval/**`、`storage/**`、`queue/**`、`config.ts`、`models.ts`、`errors.ts`、`logging.ts`）。
   - 新增能力时先判断落点：配置解析进 `config.ts`；错误类型进 `errors.ts`；公共数据结构进 `models.ts`；队列/任务状态机进 `queue/**`；网络 retry/协议解析留在 adapter 边界；不要在 `client.ts`/`index.ts` 写闭包业务或聚合计算。
3. **证据优先与单一事实源**
   - SQLite（`<dataDir>/ayaka.sqlite3`，WAL）是 canonical evidence + artifacts 的唯一事实源。
   - FTS5 word BM25、Qdrant dense 向量、manifest 都是可重建投影；查询返回的 `hits`/`context` 只来自 SQLite canonical 记录。
   - `search()` 不隐式重建索引；缺失/过期显式抛 `IndexNotReadyError`。
4. **队列与 worker 是内部实现细节**
   - 单一具体 SQLite 持久任务层（`ingest_jobs`，`SCHEMA_VERSION=2` 不变）+ 完全自动的进程内 worker：首次 `submitDocuments()` 懒启动；`Rag.open` 纯打开（不联网、不启动 worker/timer）；显式 `Rag.close()` 优雅关闭。
   - 不提供公开 `startWorker`/`WorkerHandle`/队列接口/自定义 worker/queue/logger 扩展点；内部固定队列默认参数。
   - 同一 `dataDir` 同时只允许一个存活 `Rag` 实例（`<dataDir>/.rag.lock`，冲突 `RagLockedError`）；`<dataDir>/.ingest.lock` 继续保护引擎写入。
5. **Fail fast、显式错误、无静默兜底**
   - 配置/参数/锁冲突/关闭后调用立即抛明确错误（`ConfigError`/`InvalidArgumentError`/`RagLockedError`/`JobError`/`AyakaRagError(closed)` 等）。
   - 不静默 fallback 到其他 parser/embedding/vector store/队列实现，不返回空结果掩盖基础设施故障；错误保留 `cause`/稳定 `code`。
   - 库只输出少量后台诊断日志（默认 stderr 单行 ≤500、脱敏），不引入第三方 logging 框架、不占宿主全局 logger；job 级错误通过 `JobHandle.wait()`/`snapshot()` 暴露。
6. **外部库优先、最小依赖、能删不增**
   - 运行时依赖固定 8 项：`better-sqlite3`、`@qdrant/js-client-rest`、`cheerio`、`marked`、`uuid`、`p-retry`、`p-map`、`zod`；不引入 LLM/Agent/框架/队列/日志/迁移框架。
   - 新增抽象前必须回答：现有接口哪里不够？第二个真实实现/真实边界是什么？删掉会坏什么？拒绝为“将来可能”预留接口/配置/兼容层。
7. **可验证性**
   - 每条公共契约有行为测试映射（`docs/dev/testing.md`）；静态守卫锁定公共导出/依赖方向/禁用项；`tsconfig` 开启 `noUnusedLocals`/`noUnusedParameters` 防死代码回流；`verify-package` 校验打包产物。

## 3. 公共 API 与配置边界

```ts
class Rag {
  static open(config: RagConfig, deps?: RagDependencies): Promise<Rag>;
  submitDocuments(paths: string | string[], opts?: SubmitDocumentsOptions): Promise<JobHandle>;
  search(query: string, opts?: SearchOptions): Promise<SearchResult>;
  status(): Promise<KBStatus>;
  close(): Promise<void>;
}

interface RagConfig {
  dataDir: string;
  language?: "en" | "zh";
  embedding: EmbeddingConfigInput;
  mineru?: MineruConfigInput;
  qdrant?: QdrantConfigInput;
  retrieval?: { topK?: number; maxContextChars?: number };
  ingest?: { parseConcurrency?: number; upsertBatchSize?: number };
}
interface RagDependencies { parser?: Parser; vectorStore?: VectorStore; }

interface SubmitDocumentsOptions { force?: boolean; }
interface WaitForJobOptions { timeoutMs?: number; onProgress?: (progress: JobProgress) => void; }

class JobHandle {
  readonly id: string;
  snapshot(): Promise<JobSnapshot>;
  wait(options?: WaitForJobOptions): Promise<IngestReport>;
  cancel(reason?: string): Promise<JobCancelOutcome>;
  retry(): Promise<JobRetryOutcome>;
}
```

边界规则：

- 公开面只导出 RAG 概念（`src/index.ts` 导出集合由 `tests/unit/scope-guards.test.ts` 锁定）；不导出 `AddDocumentsOptions`、`Resolved*`、queue/worker/driver/logging 内部符号。
- `RagConfig` 使用 strict schema，拒绝未知字段（包括已移除的 `queue`/`redis`/`ingest.worker`）并给出字段路径错误；`Rag.open` 不发起网络请求。
- 注入 `deps.parser` 与 `mineru` 互斥、`deps.vectorStore` 与 `qdrant` 互斥；成功 open 后注入 adapter 所有权转移给 `Rag`，由 `close()` 关闭；open 失败只清理内部创建资源并释放实例锁。
- `submitDocuments` 入队前做路径/选项校验与 manifest 兼容性预检（失败不入队）；不提供同步 `addDocuments`。
- `Rag.close()` 幂等：拒绝 pending `wait()` 为 `JobError(queue_closed)` → 停止认领/等待 active job 落盘 → 关闭 adapters/SQLite → 释放 `.rag.lock`；关闭后方法抛 `AyakaRagError(closed)`。

## 4. 分层与依赖方向

```text
公共入口：src/index.ts（仅导出）
  └─ src/client.ts（薄门面/装配/生命周期） → config / logging / models / errors
       ├─ ingestion/**      解析/发现/归一化/分块调度/streaming embed+upsert/写锁
       ├─ indexing/**       chunking/FTS5 lexical/embedding HTTP/Qdrant adapter
       ├─ retrieval/**      query rules → dense+lexical+exact → RRF → ContextBuilder
       ├─ storage/**        SQLite canonical/manifest/migrations/artifacts/file-lock
       └─ queue/**          内部单一 SQLite 队列 + 私有自动 worker
```

| 模块 | 拥有 | 禁止 |
| --- | --- | --- |
| `src/index.ts` | 公共导出列表 | 实现/业务分支/副作用 |
| `src/client.ts` | `Rag` 生命周期与公共方法装配、实例锁获取/释放、索引预检转发 | 解析/分块/检索/队列状态机/日志格式/业务聚合 |
| `src/config.ts` | strict 配置校验、默认值、secret 解析、deps 互斥、内部固定队列参数 | 运行时业务/网络调用 |
| `src/models.ts` | 公共数据结构、ID/hash 工具 | 存储/网络/框架依赖 |
| `src/errors.ts` | 错误层次与稳定 code | 业务分支/字符串驱动控制流 |
| `src/logging.ts` | 统一错误文本截断/脱敏/日志 sink/安全错误通知 | 第三方日志库/公开 logger 配置 |
| `src/storage/**` | SQLite 事实源、迁移、canonical 事务、manifest、artifacts、文件锁协议 | 依赖 parser/embedding/队列业务 |
| `src/ingestion/**` | Parser 接口、MinerU adapter、discover/document/normalize/tables、IngestionEngine 编排、写锁 | 决定队列/worker 策略；泄漏 MinerU 类型到核心模型 |
| `src/indexing/**` | section-aware chunking、FTS5 word BM25、embedding client、Qdrant adapter | 泄漏 Qdrant SDK 类型到核心；隐式重建 |
| `src/retrieval/**` | 规则分析、通道调用、RRF、ContextBuilder、证据组装 | 生成答案/LLM rewrite/解析 citation 标记 |
| `src/queue/**` | 单一内部 SQLite 队列状态机、JobHandle、worker-core 错误分类/进度 | 公开 worker/queue API、可选队列接口、自定义 jobId |

依赖方向必须保持单向：`client → {config, queue, ingestion, retrieval, storage, indexing}`；`queue → {sqlite-store, worker-core, storage/sqlite, logging}`；`worker-core → ingestion/engine`；`storage` 不依赖网络/parser/embedding/queue；`logging/models/errors/constants` 无业务依赖；`src/index.ts` 不得成为业务实现入口。

## 5. 入库与查询数据流（摘要）

```text
Rag.open(config, deps?)
  → 严格配置校验 → 获取 <dataDir>/.rag.lock（冲突 RagLockedError）
  → 打开/迁移 SQLite schema v2 → 构造 adapters/engine/pipeline/内部 SqliteQueueBackend
  → 无网络/无 worker/无定时器

Rag.submitDocuments(paths, { force? })
  → 校验 + manifest 兼容性预检（失败 IndexNotReadyError 不入队）
  → 首次懒启动内部 worker → 写入 ingest_jobs 行（自动 job-<uuid>）→ JobHandle

内部 worker（不可由用户显式控制）
  → BEGIN IMMEDIATE claim（单 active + lease）→ <dataDir>/.ingest.lock
  → IngestionEngine：波次发现/解析 → 规范化/chunk → embed/upsert 分批交错 → commitDocument 单事务
  → 进度/终态/结果/错误落盘 → 本地事件唤醒 JobHandle.wait

Rag.search(query, opts?)
  → 索引就绪校验 → analyzeQuery → (embedding 与 lexical/exact 重叠) → Qdrant dense
  → RRF 融合 → canonical chunk 还原 → ContextBuilder → SearchResult（citation/context）

Rag.close()
  → 幂等：拒绝 pending wait → 停认领/等 active job 落盘 → 关闭 adapters/SQLite → 释放 .rag.lock
```

详细队列语义（重试/退避/取消/retry/stalled/retention/固定参数/lock）见 `docs/dev/design/ingest-queue.md`。

## 6. 错误、日志与安全边界

- 错误模型见 `docs/dev/error-model.md`；关键错误：`ConfigError`、`InvalidArgumentError`、`IndexNotReadyError`、`ParserError`/`EmbeddingError`/`VectorStoreError`（`retryable`）、`StorageError`、`JobError`、`RagLockedError`、`IngestLockedError`、`IngestCancelledError`、`AyakaRagError(closed)`。
- 重试只在 adapter/client 边界（HTTP/p-retry）与内部队列 attempts/退避中发生，必须有界、幂等、保留 `cause`；取消/永久错误不重试。
- 统一内部 `src/logging.ts`（零依赖）：`clipText`/`errorMessage`/`sanitizeErrorMessage`/`redactSecrets`/`LogEntry`/`LogSink`/`writeDefaultLog`/`notifyErrorSafely`；后台队列错误默认写 stderr `[ayaka-rag queue] ...` 单行 ≤500，sink 抛错也被隔离不破坏 worker loop/timer；不暴露公开 logger/onError 配置。
- 日志/错误/report/job data 不写入 API key、Authorization、文件内容 env；job data 只含 `{version:1, paths:绝对路径, force}`；错误/日志文本截断去空白。

## 7. 扩展点政策

- 仅有真实第二实现的边界才保留接口：`Parser` 与 `VectorStore`（默认适配器 MinerU/Qdrant，测试/宿主可注入 fake/custom adapter）；Embedding 固定 OpenAI-compatible HTTP 协议。
- 不提供：插件注册表/入口点发现、框架绑定、队列 adapter/自定义 worker/自定义 jobId/logger transport、profile/preset 选择。
- 引入新抽象前按“能删不增”评审：说明现有接口不足、第二个真实实现/边界、删除会坏什么；不为“将来可能”预留。

## 8. 测试与文档契约

- 测试分层/映射见 `docs/dev/testing.md`；默认 `pnpm test` 无外部服务依赖，真实 SQLite + 本地 HTTP fake embedding + fake adapters；gated 外部集成按服务可用性运行并记录 skip 原因。
- 静态/打包守卫：`scope-guards.test.ts`（公共导出/旧模块/依赖边界）、`package-deps.test.ts`（8 依赖/无 bin）、`no-llm-deps.test.ts`、`generic-boundaries.test.ts`、`scripts/verify-package.mjs`；`tsconfig.json` 开启 `noUnusedLocals`/`noUnusedParameters`。
- 人工/审查清单：
  1. 新逻辑是否放在正确模块而不是 `index.ts`/`client.ts`？
  2. 是否新增了无第二实现的 interface/配置/fallback？能否删除？
  3. 是否破坏公共导出/错误码/数据契约/Schema？对应文档与测试是否更新？
  4. 是否新增外部依赖/网络调用/日志泄露？
  5. 默认测试是否无外部服务依赖且断言行为不弱化？

## 9. 文档地图（living docs）

- 用户使用：`README.md`、`docs/user/queue.md`
- 总体架构：`docs/dev/architecture.md`（模块地图/事实源/数据流/不变量）
- 总体设计（本文）：`docs/dev/design/sdk-design.md`
- 入库队列模块设计：`docs/dev/design/ingest-queue.md`
- 历史模块设计（仅对照）：`docs/dev/design/slice1a-minimal-rag.md`、`docs/dev/design/slice1b-ingest-queue.md`
- 错误/测试契约：`docs/dev/error-model.md`、`docs/dev/testing.md`
- 架构决策：`docs/dev/decisions/`（例如 `2026-12-26-slice1c-sdk-slimming.md`、`2026-12-27-logging-and-module-layout.md`）

## 10. 当前范围与后续

- 已实现：Slice 1a 检索核心（canonical/citation/FTS5+dense/RRF/ContextBuilder/adapters）；Slice 1b/1c 内部 SQLite 持久任务层 + 自动 worker + 单实例锁 + SDK 收口；Slice 1d 统一 logging/死 export 收敛/模块拆分。
- 后续（未实现，按需重新设计并评审）：Slice 2 表格投影/decomposition/table math/negative evidence/page-neighbor/rerank 路由；Slice 3 多模态 binding 文本投影/rerank 默认化；其他 parser/vector store adapter；宿主侧 Tool/MCP/HTTP/框架适配；独立 worker/服务化/外部部署形态；持久 embedding 缓存/指标/基准。
- 非目标一直有效：不做 Generation/ask/LLM/prompt/judge、Tool 包装、CLI/独立服务、多租户/分布式索引、公开队列/worker 扩展接口。
