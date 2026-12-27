# Design — Ingest Queue（SDK 内置 SQLite 持久任务层 + 自动 worker）

- 日期：2026-12-27（Slice 1c 当前生效设计 + Slice 1d 内部日志 helper 整理；队列契约/行为不变）
- 状态：current（确认并实现；取代 `docs/dev/design/slice1b-ingest-queue.md` 中的当前契约部分）
- 关联：`docs/dev/design/sdk-design.md`、`docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md`、`docs/dev/architecture.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`、`docs/user/queue.md`
- 历史：`docs/dev/design/slice1b-ingest-queue.md` 保留 Slice 1b 当时设计（其中外部队列可选 driver、独立 CLI、公开自定义任务 ID、公开 worker 生命周期/调参均已在 Slice 1c 删除，仅作历史对照）

## 1. 定位与原则

ayaka-rag 是轻量、可嵌入的 TypeScript RAG SDK。公开面只围绕 RAG 能力：`Rag.open/submitDocuments/search/status/close` 与 `JobHandle`（`id/snapshot/wait/cancel/retry`）。用户只配置 RAG 参数（embedding / MinerU / Qdrant / retrieval / ingest 解析并发与 upsert 批大小），不接触队列 driver、worker 配置/生命周期、外部队列服务、独立进程、CLI 或自定义任务 ID。

入库可靠性是 RAG 入库行为的一部分，由库内部完全自动管理：

- **单一内部 SQLite 持久任务层**：复用 `<dataDir>/ayaka.sqlite3` 的 `ingest_jobs` 表（`SCHEMA_VERSION=2` 不变），不引入第二队列实现/可选 queue adapter/接口包装。
- **完全自动的 in-process worker**：首次 `submitDocuments()` 懒启动（`Rag.open` 纯打开：不联网、不启动 worker、不创建定时器）；用户无需也不能显式启动/关闭 worker。
- **单 dataDir 单活 Rag 实例**：`Rag.open` 持有 `<dataDir>/.rag.lock` 至 `Rag.close()`；冲突抛 `RagLockedError(code="rag_locked", owner?)`。
- **显式优雅关闭**：`Rag.close()` 等待 active job 完成/落盘、拒绝 pending wait 为 `queue_closed`、释放锁与资源；不做进程退出自动钩子/force 关闭。
- **固定内部默认参数**：队列尝试/退避/lease/stalled/retention/poll 间隔使用固定默认值，不作为公开 `RagConfig` 暴露；测试通过不进包入口的内部时间覆盖入口（`tests/helpers/queue-timing.ts`）。

## 2. 公共契约

```ts
interface RagConfig {
  dataDir: string;
  language?: LanguageCode;
  embedding: EmbeddingConfigInput;
  mineru?: MineruConfigInput;
  qdrant?: QdrantConfigInput;
  retrieval?: { topK?: number; maxContextChars?: number };
  ingest?: { parseConcurrency?: number; upsertBatchSize?: number };
}

interface RagDependencies {
  parser?: Parser;
  vectorStore?: VectorStore;
}

class Rag {
  static open(config: RagConfig, deps?: RagDependencies): Promise<Rag>;
  submitDocuments(paths: string | string[], opts?: SubmitDocumentsOptions): Promise<JobHandle>;
  search(query: string, opts?: SearchOptions): Promise<SearchResult>;
  status(): Promise<KBStatus>;
  close(): Promise<void>;
}

interface SubmitDocumentsOptions {
  force?: boolean;
}

interface WaitForJobOptions {
  timeoutMs?: number;
  onProgress?: (progress: JobProgress) => void;
}

class JobHandle {
  readonly id: string; // 自动生成 job-<uuid>
  snapshot(): Promise<JobSnapshot>;
  wait(options?: WaitForJobOptions): Promise<IngestReport>;
  cancel(reason?: string): Promise<JobCancelOutcome>; // "removed" | "requested" | "already_finished"
  retry(): Promise<JobRetryOutcome>;                  // "requeued" | "not_failed"
}

type JobState = "waiting" | "delayed" | "active" | "completed" | "failed" | "unknown";
```

- 配置严格校验（Zod strict）：`queue`、`redis`、`ingest.worker` 等未知字段直接抛 `ConfigError(code="invalid_config")`，不创建目录/锁/DB。
- `submitDocuments` 选项只允许 `force?: boolean`；未知选项（含旧的自定义任务 ID 选项）抛 `InvalidArgumentError` 且不入队。路径校验沿用 `validateInputPaths` 并 `path.resolve()` 为绝对路径；空数组合法（no-op job）。
- 入队前做索引兼容性预检：已有 manifest 与当前 embedding model/normalize、chunking、vectorStore 不兼容时抛 `IndexNotReadyError(code="index_stale")` 且不入队。
- `JobHandle.id` 只读内部自动 ID；不提供按 ID 查询/找回/跨重启重放。`JobHandle` 不暴露 `queueName`/driver 字段。`JobSnapshot` 见 `docs/dev/error-model.md` 与用户文档。
- 关闭后调用 `Rag`/`JobHandle` 方法抛 `AyakaRagError(code="closed")`。
- 公开导出（`src/index.ts`）包含 `Rag`、`JobHandle`、错误类（含 `RagLockedError`、`JobError`、`IngestLockedError`、`IngestCancelledError` 等）、配置/模型/解析器/向量库类型与 `CONTRACT_VERSION`；不导出任何 worker/队列配置/内部实现或闭包入口。

## 3. 模块与依赖

| 模块 | 职责 |
| --- | --- |
| `src/client.ts` | `Rag` 薄门面：`open/submitDocuments/search/status/close`；获取/释放 `.rag.lock`；内部固定队列配置；装配 adapters/engine/pipeline/queue；内部 `openRagInternal`（不进 `src/index.ts`）支持测试时间覆盖 |
| `src/config.ts` | 严格 `RagConfig` schema（无 queue/redis/worker 字段）、默认值、secret 解析、deps 注入校验；内部 `ResolvedQueueConfig` 固定默认值（`resolveQueueConfig` 仅 config 内私有使用，不导出） |
| `src/models.ts` | canonical/evidence/citation/search/ingest/status/job 模型；`JobState` 仅 SQLite 实际状态；`SubmitDocumentsOptions { force? }` |
| `src/errors.ts` | 错误层次，含 `RagLockedError(code="rag_locked", owner?)` |
| `src/queue/job-data.ts` | job data zod schema `{version:1, paths, force}`、`autoJobId()`、submit/wait 参数校验；无自定义任务 ID 校验/外部队列驱动 options |
| `src/queue/sqlite-store.ts` | `ingest_jobs` 行映射与 `BEGIN IMMEDIATE` 事务状态机（enqueue/claim/lease/progress/complete/fail/cancel/retry/stalled/retention）；`SCHEMA_VERSION=2` 不变 |
| `src/queue/sqlite-backend.ts` | 唯一具体内部队列实现 + 私有自动 worker loop：`ensureWorkerStarted()`、submit/snapshot/wait/cancel/retry/close、stalled 定时扫描、心跳/取消 watcher、本地事件唤醒；`SqliteQueueBackendOptions` 接受可选内部 `logger?: LogSink`（默认 `writeDefaultLog`，不进公共配置），错误走 scope=`queue` 默认 stderr logger |
| `src/queue/job-handle.ts` | 公开 `JobHandle`：open 检查 + 参数校验，直接委托 `SqliteQueueBackend` |
| `src/queue/worker-core.ts` | 共享 `executeIngestJob`（内部）：校验 job name/data、调用 `IngestionEngine.addDocuments`、进度/取消前缀/错误分类；不依赖存储/网络 |
| `src/queue/progress.ts` | `IngestProgressTracker`、progress/report 解析守卫、job 错误消息格式化 |
| `src/logging.ts` | 统一内部 logging/错误 helper（queue/ingestion/storage/indexing 共用）：`clipText`/`errorMessage`/`sanitizeErrorMessage`/`redactSecrets`、`LogEntry`/`LogSink`、默认 stderr 单行 logger（`[ayaka-rag <scope>] ...`，≤500）、错误回调安全通知；不引入第三方日志库、不进公共 index/配置 |
| `src/queue/constants.ts` | job name/version、取消前缀、默认取消原因、stalled 原因 |
| `src/storage/file-lock.ts` | 共享独占文件锁协议（temp + `link` 原子创建、owner 内容、同主机死 PID 回收、异主机/损坏拒绝、token 校验释放、quarantine 恢复） |
| `src/storage/write-lock.ts` | `IngestWriteLock` 包装 `.ingest.lock`（引擎写锁；冲突 `IngestLockedError`） |
| `src/storage/instance-lock.ts` | `RagInstanceLock` 包装 `.rag.lock`（实例独占；冲突 `RagLockedError`） |
| `src/storage/{sqlite,migrations,rows,manifest,index-compat,evidence-store,artifacts}.ts` | canonical/FTS/manifest/artifacts 存储与 schema v2 迁移（本次不改 schema） |
| `src/ingestion/**`、`src/indexing/**`、`src/retrieval/**`、`src/query/**`、`src/text/**`、`src/resources.ts` | Slice 1a/1b 既有解析、波次/分批入库引擎、检索与资源；Slice 1d 已将 engine 拆为 `discovery.ts`/`document.ts`/`embedding-vectors.ts`、MinerU/normalizer 拆入同名子目录，行为不变 |

依赖方向：`client` → `{config, queue/sqlite-backend, storage/instance-lock, ingestion, retrieval, storage, indexing}`；`queue/sqlite-backend` → `{queue/sqlite-store, queue/worker-core, storage/sqlite, config, models, errors, logging}`；`queue/job-handle` → `queue/sqlite-backend`；`worker-core` → `{ingestion/engine, logging}`；`storage/file-lock`/`write-lock`/`instance-lock` 不依赖 queue/ingestion/retrieval；`logging`/`models`/`errors`/`constants` 无业务依赖。`src/queue/` 只保留上述内部模块（无独立 logging 模块），不存在队列 adapter 接口/转发层。

## 4. 生命周期

### 4.1 `Rag.open(config, deps?)`

1. `resolveConfig` 严格校验配置（未知字段/缺失 secret/非法 endpoint 等 fail fast，不触碰 `dataDir`）；加载语言资源。
2. 构造 `RagInstanceLock(dataDir)` 并 `acquire("rag:<pid>")`：创建目录、写临时锁文件、`link()` 到 `<dataDir>/.rag.lock`；若锁存在：同主机死 PID 可回收（校验 token 后 quarantine 删除）；存活 PID/异主机/损坏内容抛 `RagLockedError(code="rag_locked", owner?)`，不抢占/不重试。
3. 打开 `<dataDir>/ayaka.sqlite3`（WAL、`busy_timeout`、迁移到 schema v2），构造 parser/vectorStore/embedder/lexical/engine/pipeline 与 `SqliteQueueBackend`。
4. 构造过程中不启动内部 worker、不创建定时器、不发网络请求（MinerU/Qdrant/embedding 均未调用）。
5. 任一步骤失败：关闭本次内部创建的 adapters/embedder/DB（不关闭调用方注入的 adapters），释放 `.rag.lock`（释放失败不掩盖原构造错误），保持 fail fast。

### 4.2 `submitDocuments(paths, opts?)`

1. `assertOpen()` → 校验路径/选项 → 索引兼容性预检（失败不入队、不启动 worker）。
2. `queue.ensureWorkerStarted()`（懒启动、幂等；启动失败即抛错，不创建坏 job）：创建唯一 runtime（ownerId `sqlite:<hostname>:<pid>:<uuid8>`），先执行一次 stalled 恢复扫描（失败会清理并抛错），再设置 `stalledIntervalMs` 定时扫描并启动内部 loop。
3. `queue.submit({paths, force})`：`autoJobId()` 生成 `job-<uuid>`，`enqueueJob` 插入 `waiting` 行（碰撞按 `JobError(queue_error)` fail fast）；发出本地唤醒事件。
4. 返回 `JobHandle`（绑定当前 Rag 的 open 检查、backend 与 id）。

### 4.3 内部 worker loop（用户不可见/不可控）

- 循环 `while (runtime.running)`：`claimNextJob`（`BEGIN IMMEDIATE`：先回收过期 lease，再检查有效 active 行，存在则返回 null，保证队列级单 active；按 `run_at/seq` 认领最早可运行任务）；无任务时 `waitForWake`（本地 `wake` 事件立即唤醒或超时 `pollIntervalMs` 轮询）。
- 处理任务：创建 `AbortController`；心跳每 `max(10, floor(lockDurationMs/2))` 毫秒 `renewLease`（失败视为 lease 丢失：abort + stderr 诊断，不写终态）；取消 watcher 立即检查 + 本地 `cancel:<id>` 事件 + 每 `cancelPollIntervalMs` 读取行取消请求（非 owned → lease lost；cancelled → abort）；调用 `executeIngestJob`（内部）执行 `IngestionEngine.addDocuments`（波次解析、单文档流式 embed/upsert、commit、写锁、进度）；进度写 `progress_json` 并发出 `job:<id>` 事件。
- 终态落盘：`completed` → `completeJob` 写 `result_json/progress_json`；`failed/cancelled` → `failJob` 计算 `attempts`、退避或终态；lease 丢失时不覆盖新 owner，由 stalled 机制重排；发 `job:<id>` 事件唤醒本地 wait。
- 后台队列/worker 级错误（stalled 扫描、claim/心跳/取消 watcher/progress 写入失败等）统一走 `src/logging.ts` 的默认 stderr logger（scope=`queue`，`[ayaka-rag queue] ...` 单行 ≤500 字符）；内部可注入可选 `LogSink` 供内部/测试使用，不提供公开回调/公开 logger 配置、不静默吞 job 失败（job 失败经 `wait()`/`snapshot()` 暴露）。

### 4.4 `Rag.close()`

- 幂等（缓存同一个 `closePromise`）；先置 `closed=true`，后续 `Rag`/`JobHandle` 方法立即抛 `AyakaRagError(code="closed")`。
- 依次尝试（收集第一个错误继续执行）：
  1. `queue.close()`：置 backend closed，拒绝所有 pending wait 为 `JobError(code="queue_closed")`；若 worker 已启动，令 `running=false`、唤醒空闲等待、清除 stalled 定时器、等待 `loopPromise`（当前 active job 完成/失败落盘）；移除监听。
  2. 关闭 parser、vectorStore、embedder。
  3. 关闭 SQLite DB。
  4. 释放 `.rag.lock`（token 校验）。
- 全部尝试后若存在第一个错误则抛出；否则 resolve。释放后同一 `dataDir` 可再次 `Rag.open`。

### 4.5 重开与恢复

- `Rag.open` 不启动 worker：重开后 `waiting`/`delayed` 行保持；下一次 `submitDocuments()` 触发 `ensureWorkerStarted()` 后，worker 按 `run_at`/`seq` 顺序消费已就绪任务（包括积压与新的已就绪任务；未到期 `delayed` 任务不阻塞新就绪任务）；旧 `JobHandle` 属于已关闭实例，不可跨重启使用；无按 ID 找回/跨重启 `retry()`。
- 未完成 `active` 行（崩溃/强杀等价）由启动时立即扫描、周期 `stalledIntervalMs` 扫描及 claim 事务内回收：`stalled_count+1`，超过 `maxStalledCount` → `failed`（`STALLED_FATAL_REASON`），否则回 `waiting` 重跑。
- 已提交文档重试/重放按 sourceHash 等幂等跳过；`JobHandle.retry()` 仅对存活实例上的 `failed` 行有效。

## 5. 内部固定队列参数

`ResolvedQueueConfig` 仅在 `src/config.ts` 内部定义，由 `resolveQueueConfig(overrides?)` 生成；公开 `RagConfig` 无任何对应字段：

| 字段 | 默认值 |
| --- | --- |
| `attempts` | 3 |
| `backoffDelayMs` | 1000 |
| `lockDurationMs` | 30000 |
| `stalledIntervalMs` | 30000 |
| `maxStalledCount` | 1 |
| `keepCompleted` | 1000 |
| `keepFailed` | 1000 |
| `pollIntervalMs` | 500 |
| `cancelPollIntervalMs` | 500 |

测试辅助 `tests/helpers/queue-timing.ts` 调用 `openRagInternal`（`src/client.ts` 导出、但不由 `src/index.ts` 导出）传入毫秒级时间覆盖，使重试/取消/lease 测试快速确定；不暴露给包用户。

## 6. 锁协议（`.rag.lock` 与 `.ingest.lock`）

两者共用 `src/storage/file-lock.ts` 的同一套协议，仅锁文件名、错误类型与消息标签不同：

- 获取：`mkdir(dataDir, {recursive:true})` → 写临时文件 `<lock>.<pid>.<token>.tmp`（`wx`，内容 `{token,pid,hostname,owner,acquiredAt}`）→ `link(temp, lockPath)` 原子发布（最多 2 次尝试，EEXIST 进入 existing 处理）→ 清理临时文件。
- existing 处理：内容不可解析/字段不完整 → 冲突错误（`retryable:false` 语义，拒绝删除）；不同 hostname → 冲突错误（refusing to steal）；同 hostname 用 `process.kill(pid,0)` 判断存活（ESRCH 死、EPERM 活）：存活 → 冲突错误，`owner` 带占用者信息；死亡 → 将锁 `rename` 到 quarantine 临时文件并校验 token，匹配则删除 quarantine 重试 `link`，若 token 已被新 owner 替换则恢复锁并重试/报告冲突（不误删他人锁）。
- 释放：token 校验（quarantine + rename）；文件消失/token 不匹配 → `StorageError(code="lock_release_failed")`，不删他人锁；action 本身抛错时保留原错误。
- 错误类型：`.ingest.lock` → `IngestLockedError(code="ingest_locked", owner?, retryable 默认 true)`；`.rag.lock` → `RagLockedError(code="rag_locked", owner?)`。失败/释放的存储错误统一 `StorageError(code="lock_error"/"lock_release_failed")`。

## 7. 错误语义

- 队列/任务边界错误详见 `docs/dev/error-model.md`。要点：
  - `JobError` codes：`queue_error`（SQLite busy 可重试，其余通常不可）、`queue_closed`、`job_failed`、`job_cancelled`、`wait_timeout`（`retryable=true`，不取消 job）、`job_not_found`；字段 `retryable`、内部任务标识诊断、`attemptsMade`、`cause`。
  - `RagLockedError(code="rag_locked", owner?)`；`IngestLockedError(code="ingest_locked", owner?)`；`IngestCancelledError(code="cancelled")`；`ConfigError`（`invalid_config`/`missing_embedding`/`missing_secret`/`unknown_language`/`missing_resource` 等）；`AyakaRagError(code="closed")`。
  - 后台 worker 错误只走默认 stderr logger（截断）；job 级失败通过 `wait()` reject / `snapshot()` 暴露，不提供公开 worker 错误回调。
- 错误分类见 `worker-core.ts`：永久失败（Config/InvalidArgument/IndexNotReady/closed/schema_mismatch/adapter retryable=false/非法 job name/data/取消）不重试；可重试（Embedding/VectorStore/Parser retryable=true、其它 StorageError、IngestLockedError、未知异常）走 attempts + 指数退避；取消使用 `AyakaJobCancelled: ` 前缀与 `cancelled` 列/`cancelled` 标记统一识别，完成优先于取消。

## 8. 测试与验证

- 默认测试（无外部服务）：`queue-contracts.test.ts`、`queue-failfast.test.ts`、`sqlite-queue-store.test.ts`、`sqlite-queue.test.ts`、`instance-lock.test.ts`、`write-lock.test.ts`、`logging.test.ts`、`rag-facade.test.ts`、`integration/fake-e2e.test.ts`、`sqlite-store.test.ts`、`ingestion-engine.test.ts`、静态/打包守卫（`package-deps`/`no-llm-deps`/`scope-guards`/`verify-package.mjs`）。
- 覆盖重点：自动 worker 懒启动/幂等/单 active 串行、重开 pending 任务在下次 submit 被消费、自动 ID 与无 `queueName`、重试/退避/永久/partial、waiting/active 取消与 `retry()`、过期 lease 恢复、优雅关闭/关闭幂等/pending wait `queue_closed`/closed 错误、隐藏队列配置拒绝、单实例 `.rag.lock`（同进程双开/close+reopen/死 PID/异主机/损坏/构造失败释放/与 `.ingest.lock` 独立）、schema v2 与迁移、默认无网络/无外部服务。
- 可选 gated 集成测试仅覆盖 MinerU/Qdrant/embedding HTTP 服务；无队列外部服务集成。

## 9. 限制与非目标

- 不做独立服务/HTTP API/MCP/Web UI/Docker/多租户/多 KB 路由/CLI/bin；不做自定义 worker/queue adapter 扩展点。
- 不做多主机共享 dataDir/分布式锁/多 Rag 共享 dataDir；不支持 force 关闭/进程退出自动钩子。
- 不做持久 embedding 缓存、吞吐/内存基准、指标栈、优先级/限流/调度器/每文件子 job；不改变 Slice 1a 检索/证据/citation 契约与引擎语义；不改变 schema v2；Slice 2/3 能力留后续设计。
- 若未来需要外部队列/独立 worker/跨进程消费，应按新部署形态重新设计并评审，而不是在当前公开面预留接口或调参。
