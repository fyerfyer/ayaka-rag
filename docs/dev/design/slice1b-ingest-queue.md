# Design — Slice 1b：默认持久化入库队列（SQLite 默认 + BullMQ 可选）


> **历史说明（2026-12-26 Slice 1c 更新）**：本文记录 Slice 1b 当时的设计/实现（含 BullMQ/Redis 可选 driver、独立 CLI/bin、公开自定义 `jobId`、`startWorker`/`WorkerHandle`/`StartWorkerOptions`/`ingest.worker`、队列配置与 `QueueService`/`IngestQueueBackend` 接口等）。这些部分已被 Slice 1c 删除/替代：ayaka-rag 收敛为轻量 RAG SDK，只保留内部单一 SQLite 持久任务层（schema v2 不变）与完全自动的 in-process worker（首次 `submitDocuments()` 懒启动），并新增单 dataDir 实例锁 `<dataDir>/.rag.lock` 与 `RagLockedError`。当前契约以 `docs/dev/design/ingest-queue.md`、`docs/dev/architecture.md` 与 ADR `docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md` 为准；以下内容仅作历史对照，不再代表当前实现/公开承诺。

- 状态：历史设计记录（2026-12-26）；当前契约以 `docs/dev/design/sdk-design.md`、`docs/dev/design/ingest-queue.md`、`docs/dev/architecture.md` 与 ADR 为准
- 关联：`docs/dev/decisions/2026-12-26-slice1b-default-durable-queue.md`、`docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md`、`docs/dev/design/sdk-design.md`、`docs/dev/design/ingest-queue.md`、`docs/dev/architecture.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`
- 用户文档：`docs/user/queue.md`

## 1. 决策与边界

- **默认 `queue.driver="sqlite"`**：复用 `<dataDir>/ayaka.sqlite3`（schema v2 的 `ingest_jobs` 表），无需额外服务；`submitDocuments()` 持久化 job，worker（`startWorker()` 或 `ayaka-rag worker --config <path>`）消费。
- **可选 `queue.driver="bullmq"`**：显式配置 `redis` 时使用 `bullmq`（调研 6.9.1；`package.json` 最终 `^6.9.2`、lockfile 6.9.2）+ `ioredis@^6.2.0`；Redis 只做队列/协调，不是事实源。
- **公共 API 不提供 `Rag.addDocuments`**（2026-12-26 用户确认删除）；入库唯一公共路径是 `submitDocuments` + worker + `JobHandle`，提交不会隐式创建 worker。`AddDocumentsOptions` 不随包入口导出（仅 `IngestionEngine.addDocuments` 内部使用）；公共进度类型为 `JobProgress`（`IngestEvent` 仍作为引擎内部事件类型保留导出）。
- **`JobHandle.retry()` 纳入**；不做持久 embedding 缓存、吞吐基准、Prometheus/OTel、FlowProducer 每文件子 job、多主机/跨主机共享 dataDir、`WorkerHandle.close({force})`、CLI status/list。
- SQLite 是唯一事实源（canonical + artifacts；队列行与 canonical 同库但独立表）；Qdrant/FTS5/manifest 是可重建投影；`Rag.open` 不联网（不连接 Redis，仅打开/迁移 SQLite）；`search` 不隐式重建。

## 2. 公共 API 与配置

### 2.1 公开方法/类型

```ts
class Rag {
  static open(config: RagConfig, deps?: RagDependencies): Promise<Rag>;
  submitDocuments(paths: string | string[], opts?: SubmitDocumentsOptions): Promise<JobHandle>;
  startWorker(opts?: StartWorkerOptions): Promise<WorkerHandle>; // 幂等
  search(query: string, opts?: SearchOptions): Promise<SearchResult>;
  status(): Promise<KBStatus>;
  close(): Promise<void>;
}
// 无 Rag.addDocuments（Rag.prototype.addDocuments === undefined）
```

`src/index.ts` 公开导出：值 `Rag`、`JobHandle`、错误类（`AyakaRagError`、`ConfigError`、`InvalidArgumentError`、`IndexNotReadyError`、`ParserError`、`EmbeddingError`、`VectorStoreError`、`StorageError`、`JobError`、`IngestLockedError`、`IngestCancelledError`）、`CONTRACT_VERSION`；类型 `RagConfig`、`QueueConfigInput`、`RedisConfigInput`、`QueueDriver`、`JobProgress`、`JobState`、`JobSnapshot`、`JobCancelOutcome`、`JobRetryOutcome`、`SubmitDocumentsOptions`、`WaitForJobOptions`、`StartWorkerOptions`、`WorkerHandle` 及既有 canonical/search/parser/vector 类型。不导出 `AddDocumentsOptions`/`Resolved*`/`QueueService`/`IngestQueueBackend`/BullMQ/ioredis 类型/`IngestWriteLock`/`runCli`。

```ts
interface SubmitDocumentsOptions { force?: boolean; jobId?: string }
interface WaitForJobOptions { timeoutMs?: number; onProgress?: (progress: JobProgress) => void }
interface StartWorkerOptions { onError?: (error: Error) => void }
interface WorkerHandle {
  readonly queueName: string;
  readonly driver: QueueDriver;
  waitUntilReady(): Promise<void>; // 关闭后 reject JobError(queue_closed)
  close(): Promise<void>;          // 幂等、仅优雅关闭（无 force）
}
class JobHandle {
  readonly id: string;
  readonly queueName: string;
  snapshot(): Promise<JobSnapshot>;
  wait(options?: WaitForJobOptions): Promise<IngestReport>;
  cancel(reason?: string): Promise<JobCancelOutcome>; // "removed" | "requested" | "already_finished"
  retry(): Promise<JobRetryOutcome>;                  // "requeued" | "not_failed"
}
type JobProgressStage = "queued" | "discover" | "parse" | "normalize" | "chunk"
  | "embed" | "upsert" | "commit" | "completed" | "failed" | "cancelled";
interface JobProgress {
  stage: JobProgressStage;
  completed: number; total: number; percent: number; // floor(completed/total*100)，total=0 为 0；completed 终态 100
  currentPath?: string; stageCompleted?: number; stageTotal?: number;
}
type JobState = "waiting" | "delayed" | "active" | "completed" | "failed"
  | "paused" | "prioritized" | "waiting-children" | "unknown";
interface JobSnapshot {
  id: string; state: JobState; attemptsMade: number; maxAttempts: number;
  progress: JobProgress | null; result: IngestReport | null;
  failedReason: string | null; cancelled: boolean;
}
```

- `JobHandle` 所有方法先检查 `Rag` open 状态（关闭后 `AyakaRagError(code="closed")`）；`cancel(reason)` 显式 `reason` 必须非空字符串（否则 `InvalidArgumentError`）；`wait` 选项严格校验（未知 key/非正整数 `timeoutMs`/非函数 `onProgress` → `InvalidArgumentError`）；`startWorker` 选项严格校验（仅 `onError` 函数）。
- `submitDocuments(paths, opts)`：`paths` 字符串或字符串数组，每项非空字符串，随后全部 `path.resolve` 为绝对路径；允许空数组（no-op job，返回空报告）。`opts` 仅 `force`（boolean）与 `jobId`（`^[A-Za-z][A-Za-z0-9_-]{0,127}$`）；未提供 `jobId` 生成 `job-<uuid>`。入队前做索引兼容性预检：已有 manifest 与当前 embedding model/normalize、chunking、vectorStore 不兼容 → `IndexNotReadyError(code="index_stale")` 且不写队列。
- 关闭：`WorkerHandle.close()` 先停止认领新 job 并等待当前 active job 完成/失败落盘，之后可重新 `startWorker`；`Rag.close()` 幂等，先 `queueService.close()`（reject pending wait 为 `JobError(queue_closed)` → graceful worker → backend 连接/状态），再依次关闭 parser/vectorStore/embedder/DB（全部尝试，抛第一个错误）。

### 2.2 配置与校验

```ts
interface QueueConfigInput {
  driver?: "sqlite" | "bullmq";   // default "sqlite"
  kbId?: string;                  // default sha256(path.resolve(dataDir)).slice(0,12); ^[A-Za-z0-9_-]{1,64}$
  attempts?: number;              // default 3; int >= 1
  backoffDelayMs?: number;        // default 1000; int >= 0
  lockDurationMs?: number;        // default 30000; int >= 100
  stalledIntervalMs?: number;     // default 30000; int >= 100
  maxStalledCount?: number;       // default 1; int >= 0
  keepCompleted?: number;         // default 1000; int >= 0; sqlite 必须 >= 1
  keepFailed?: number;            // default 1000; int >= 0; sqlite 必须 >= 1
  pollIntervalMs?: number;        // default 500; int >= 10; 仅 sqlite；bullmq 显式设置 -> ConfigError
  cancelPollIntervalMs?: number;  // default 500; int >= 10
}
interface RedisConfigInput {
  url: string;                    // 仅 bullmq 必需且只允许 bullmq；redis:// 或 rediss:// 且含 hostname
  prefix?: string;                // default "ayaka"; ^[A-Za-z0-9_.-]+$
  connectTimeoutMs?: number;      // default 5000; int >= 1
}
// resolved: queueName = `ingest-${kbId}`；ResolvedConfig.redis 仅 bullmq 非 null
```

校验（`resolveConfig`/`Rag.open`，`ConfigError` 含字段路径；未知字段 strict 拒绝）：

- `queue.driver` 默认 `"sqlite"`；非法值 `invalid_config`。
- `redis` 存在但 `driver !== "bullmq"` → `invalid_config`（`"redis config requires queue.driver=\"bullmq\""`）。
- `driver === "bullmq"` 且无 `redis` → `ConfigError(code="missing_redis", "redis.url is required when queue.driver=\"bullmq\"")`。
- `driver === "bullmq"` 且显式 `pollIntervalMs` → `invalid_config`（消息提示仅 sqlite 支持）。
- `driver === "sqlite"` 且 `keepCompleted < 1 || keepFailed < 1` → `invalid_config`。
- 数值范围/整数按上面注释；`kbId`/`prefix` 正则；`redis.url` 必须可被 `new URL` 解析且协议为 `redis:`/`rediss:`、含 hostname（错误消息不回显原始凭据）。
- 默认 `kbId` 派生词 `queueName`；`kbId` 默认值由 `node:crypto` sha256 实现，与 `models.sha256Hex` 同算法（测试直接锁定行为）。

### 2.3 错误

新增：

```ts
class JobError extends AyakaRagError {
  readonly retryable: boolean; readonly jobId?: string; readonly attemptsMade?: number;
}
class IngestLockedError extends AyakaRagError { // default code "ingest_locked"; retryable default true
  readonly retryable: boolean;
  readonly owner?: { pid?: number; hostname?: string; owner?: string; acquiredAt?: string };
}
class IngestCancelledError extends AyakaRagError { // default code "cancelled"; retryable default false
  readonly retryable: boolean;
}
```

`JobError` 使用 code：`queue_error`（SQLite 操作失败；`SQLITE_BUSY`/`SQLITE_LOCKED`/database locked 时 `retryable=true`，其余通常 false；损坏 payload 也是 `queue_error`）、`redis_unavailable`（连接类错误，`retryable=true`）、`queue_closed`、`job_failed`、`job_cancelled`、`wait_timeout`（`retryable=true`）、`job_not_found`。详见 `docs/dev/error-model.md`。

## 3. 模块边界与依赖

| 模块 | 职责 |
| --- | --- |
| `src/queue/constants.ts` | `INGEST_JOB_NAME="ingest"`、`INGEST_JOB_VERSION=1`、`CANCEL_REASON_PREFIX="AyakaJobCancelled: "`、`CANCEL_MARKER_TTL_SECONDS=86400`、`DEFAULT_CANCEL_REASON="cancelled by caller"`、`STALLED_FATAL_REASON` |
| `src/queue/job-data.ts` | `IngestJobData` zod schema `{version:1, paths, force}`、`SubmitOptions`、`validateSubmitPaths/validateSubmitOptions/validateWaitOptions/validateStartWorkerOptions`、`validateJobId`、`buildIngestJobData/parseIngestJobData`、`buildBullJobOptions`、`autoJobId` |
| `src/queue/progress.ts` | `IngestProgressTracker`（`IngestEvent`→`JobProgress`）、`parseJobProgress/parseJobProgressJson`、`parseIngestReport/parseIngestReportJson`、`jobErrorMessage` |
| `src/queue/worker-core.ts` | 共享 `executeIngestJob`：校验 job name/data、progress tracker、调用 `engine.addDocuments`、错误分类、取消前缀/最终进度归一化；**不 import bullmq/SQLite/Redis** |
| `src/queue/queue-backend.ts` | 内部 `IngestQueueBackend` 接口（`submit/snapshot/wait/cancel/retry/startWorker/close/isClosed`），两个真实实现：sqlite/bullmq |
| `src/queue/job-handle.ts` | 公开 `JobHandle`：参数校验、`assertOpen`、委托 backend |
| `src/queue/queue-service.ts` | 懒实例化唯一 backend（按 driver），对 `Rag` 暴露 `submitDocuments/startWorker/close/assertOpen` |
| `src/queue/sqlite-store.ts` | `ingest_jobs` 事务化操作与行映射；错误包装/ busy 判定 |
| `src/queue/sqlite-backend.ts` | SQLite worker loop（stalled/heartbeat/cancel timer、graceful close）、本地 `EventEmitter` 唤醒、`wait()` 事件+轮询、cancel/retry/snapshot |
| `src/queue/redis.ts` | ioredis 连接工厂（producer/consumer 不同参数）、`ensureRedisReady`、`closeRedisConnection`、`toQueueError`、连接错误识别 |
| `src/queue/bullmq-backend.ts` | BullMQ `Queue/Worker/QueueEvents`、取消标记、snapshot/wait/cancel/retry/worker/close、UnrecoverableError 映射 |
| `src/queue/logging.ts` | 文本截断、Redis URL 脱敏、默认 stderr logger |
| `src/client.ts` | 薄门面：`open/submitDocuments/startWorker/search/status/close`、索引预检、`QueueService` 装配 |
| `src/models.ts` / `src/errors.ts` / `src/config.ts` / `src/index.ts` | 公共类型（含内部 `AddDocumentsOptions`）、错误类、配置校验、公共导出（不导出 `AddDocumentsOptions`） |
| `src/ingestion/paths.ts` | 共享 `validateInputPaths`（从 engine 迁出，保留 Slice 1a 规则/消息） |
| `src/ingestion/engine.ts` | `IngestionEngine.addDocuments`（内部）：波次解析、单文档 streaming embed/upsert、embed 进度、AbortSignal、写锁、失败清理、`embedBatchSize` |
| `src/storage/write-lock.ts` | `IngestWriteLock.runExclusive(owner, fn)`；`<dataDir>/.ingest.lock` 协议 |
| `src/storage/migrations.ts` | `SCHEMA_VERSION=2`；migration v2 `INGEST_JOBS_SCHEMA_SQL`（`ingest_jobs` + 2 索引）；v0/v1 升级 |
| `src/cli.ts` | `#!/usr/bin/env node`；`worker --config <path>`/`--help`；`parseCliArgs`/`runCli`（不进公共 index） |

依赖方向：`client` → `queue-service` → `{sqlite-backend|bullmq-backend}` → `worker-core`/`sqlite-store`/`redis` → `ingestion/engine`；`job-handle` → `queue-backend`；`storage/write-lock` 不依赖 queue；`bullmq`/`ioredis` **只允许**在 `src/queue/bullmq-backend.ts` 与 `src/queue/redis.ts` import（scope-guards 静态扫描）。`models/errors/constants` 无业务/网络依赖。

## 4. 共享执行核心（worker-core）

`executeIngestJob({jobId, jobName, rawData, engine, signal, onProgress, onError})`：

1. 创建 `IngestProgressTracker` 并立即上报初始 `{stage:"queued", completed:0, total:0, percent:0}`。
2. `jobName !== "ingest"` → 永久失败 `invalid_job_name: expected ingest, received <name>`；`rawData` 不能通过 `{version:1, paths:string[], force:boolean}` strict schema → 永久失败 `invalid_job_data: ...`；均不调用引擎。
3. 调用 `engine.addDocuments(parsed.paths, {force, signal, progress: (event) => emitProgress(tracker.onEvent(event))})`；成功后 `markCompleted()`（`stage:"completed", completed=total, percent:100`）并上报最终进度，返回 `{status:"completed", report, finalProgress}`。
4. 捕获异常：若 `signal.aborted` 或 `error instanceof IngestCancelledError` → 取消失败：`failedReason = "AyakaJobCancelled: " + reason`（reason 优先 `IngestCancelledError.cause` 非默认值，否则 `signal.reason`，再否则默认中文/英文默认 `"cancelled by caller"`；字符串化截断 200 字符，最终 failedReason 截断 500），`markCancelled()`，返回 `{status:"failed", cancelled:true, retryable:false, failedReason, finalProgress}`。
5. 其它错误：`markFailed()`，按 `classifyJobError` 分类，`failedReason = formatJobError(error)` 即 `ErrorName[code]: message`（无 name/code 用 `Error[error]`；字符串用 `Error[error]`；截断 500），返回 `{status:"failed", cancelled:false, retryable, failedReason, finalProgress}`。
6. `onProgress` 抛出的异常被捕获并交给 `onError`，不中止 job；`executeIngestJob` 内部 `onError` 回调异常不再抛出（经 `notifyErrorSafely` 隔离并回退默认 stderr 日志；backend 的 progress writer 自己捕获网络/DB 错误上报）。

分类矩阵（`classifyJobError`）：

| 错误 | retryable | 结果（SQLite / BullMQ） |
| --- | --- | --- |
| `IngestCancelledError` / signal aborted | false | 取消失败（`cancelled:true`，前缀 reason） / `UnrecoverableError(failedReason)` |
| `ConfigError` / `InvalidArgumentError` / `IndexNotReadyError` / `AyakaRagError(code="closed")` | false | 立即 failed（attempts+1） / `UnrecoverableError` |
| `StorageError(code="schema_mismatch")` | false | 立即 failed / `UnrecoverableError` |
| `StorageError` 其它 code | true | attempts/backoff / 普通 Error 重试 |
| `EmbeddingError` / `VectorStoreError` / `ParserError` | `error.retryable` | 按 retryable 决定 |
| `IngestLockedError` | true | 重试（退避后） |
| 未知 `Error` / 非 Error | true | 重试 |

`IngestProgressTracker` 的状态：`discover` 设置 `total` 并清零 `completed`；`file started` 更新 `stage/currentPath` 并清空 stage 计数；`progress`（embed/upsert）更新 `stage/stageCompleted/stageTotal`；`file done/skipped/failed` 递增 `completed`（不超过 total）；`percent = total>0 ? floor(completed/total*100) : 0`；`markCompleted` 强制 `percent:100`。进度/报告 JSON 由 zod/手写 guard 校验，损坏 → `JobError(queue_error)`。

## 5. SQLite driver（默认）

### 5.1 Schema v2

`src/storage/migrations.ts`：`SCHEMA_VERSION=2`，`MIGRATIONS=[v1 INITIAL_SCHEMA_SQL, v2 INGEST_JOBS_SCHEMA_SQL]`。v2 SQL（`IF NOT EXISTS` 幂等）：

```sql
CREATE TABLE IF NOT EXISTS ingest_jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  data_json TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('waiting','delayed','active','completed','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL,
  backoff_delay_ms INTEGER NOT NULL,
  run_at INTEGER NOT NULL,
  progress_json TEXT,
  result_json TEXT,
  failed_reason TEXT,
  cancelled INTEGER NOT NULL DEFAULT 0,
  cancel_reason TEXT,
  stalled_count INTEGER NOT NULL DEFAULT 0,
  lease_owner TEXT,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_ready ON ingest_jobs(state, run_at, seq);
CREATE INDEX IF NOT EXISTS idx_ingest_jobs_retention ON ingest_jobs(state, seq);
```

`migrateDatabase` 校验迁移列表连续从 1 开始；`user_version` 高于最新版本 → `StorageError(schema_mismatch)` 不执行 SQL；待执行迁移在单个事务中依次 `exec` + `PRAGMA user_version = n`；失败回滚并抛 `StorageError(sqlite_error)`（保留已有 `StorageError`）。v0 库经 v1（`IF NOT EXISTS`）→v2；v1 库只执行 v2，canonical 数据保持。

升级/回滚：v2 后旧代码（支持 v1）打开会 `schema_mismatch`；回滚需停进程后恢复备份，或手工删除 `ingest_jobs`/两索引并 `PRAGMA user_version=1`（丢弃队列记录，canonical 保留）；详见 `docs/user/queue.md` §7。

### 5.2 store 操作（`sqlite-store.ts`）

时间一律 epoch ms（`now` 注入便于单测）；所有写操作在 `runOp` 中包装错误（`SQLITE_BUSY*`/`SQLITE_LOCKED`/`database is locked`/`database table is locked` → `JobError(queue_error, retryable:true)`，其余 `JobError(queue_error, retryable:false)`；已 `JobError` 原样抛出），并使用 `BEGIN IMMEDIATE`（`db.transaction(fn).immediate()`）。

- `enqueueJob(db,{id,name,dataJson,maxAttempts,backoffDelayMs,now},retention)`：immediate 事务；若 `id` 已存在返回 `{row, created:false}`（不覆盖、不重复）；否则插入 `state='waiting', attempts=0, run_at=now, created_at=now`，随后 `pruneJobs`，返回 `{row, created:true}`。
- `getJob(db,id)`：单行映射；非法 state 抛 `JobError(queue_error)`。
- `claimNextJob(db,{owner,now,lockDurationMs,maxStalledCount},retention)`：immediate 事务：
  1. 先执行过期 active 回收（同 `recoverStalled` 内部逻辑）；
  2. 若存在 `state='active' AND (lease_expires_at IS NULL OR lease_expires_at > now)` 的有效 active 行 → 返回 `{job:null, recovered}`（**队列级单 active**）；
  3. 选 `state IN ('waiting','delayed') AND run_at <= now ORDER BY seq ASC LIMIT 1`；更新 `state='active', lease_owner=owner, lease_expires_at=now+lockDurationMs, started_at=COALESCE(started_at, now)`；裁剪；返回 `{job, recovered}`。
- `recoverStalled(db,{now,maxStalledCount},retention)`：immediate 事务；查 `state='active' AND lease_expires_at IS NOT NULL AND lease_expires_at <= now ORDER BY seq ASC`；对每行 `stalled_count+1`：若 `newCount > maxStalledCount` → `state='failed', cancelled=0, cancel_reason=NULL, failed_reason=STALLED_FATAL_REASON ("stalled: job stalled more than allowable limit"), finished_at=now, lease NULL`；否则 `state='waiting', run_at=now, failed_reason=NULL, lease NULL`；裁剪；返回 `{requeued, failed}`。
- `renewLease(db,{id,owner,now,lockDurationMs})`：UPDATE `lease_expires_at=now+lockDurationMs WHERE id=? AND state='active' AND lease_owner=?`；返回 `changes>0`。
- `readCancelRequest(db,{id,owner})`：返回 `{exists, owned: state==='active' && lease_owner===owner, cancelled, cancelReason}`。
- `updateJobProgress(db,{id,owner,progress})`：UPDATE `progress_json` WHERE active+owner；返回 `changes>0`。
- `completeJob(db,{id,owner,result,progress,now},retention)`：immediate；UPDATE `state='completed', result_json, progress_json, failed_reason=NULL, cancelled=0, cancel_reason=NULL, finished_at=now, lease NULL` WHERE active+owner；`changes=0` 返回 false（lease 丢失不覆盖）；成功则裁剪并返回 true。
- `failJob(db,{id,owner,cancelled,cancelReason?,retryable,failedReason,progress,now},retention)`：immediate；行不存在或非 active/owner 不匹配 → `{transition:"lost"}`；`attempts = row.attempts+1`；`effectiveCancelled = cancelled || row.cancelled`（active 取消请求与可重试失败竞态时在事务内终结为取消，不进入 delayed）；若 `effectiveCancelled || !retryable || attempts >= max_attempts` → `state='failed', attempts, failed_reason, cancelled, cancel_reason, progress_json, finished_at=now, lease NULL`（取消时 `cancel_reason` 用传入 reason / row.cancelReason / 默认，`failed_reason` 保证以取消前缀开头）；裁剪；返回 `{transition:"failed", attempts}`；否则 `delay = backoff_delay_ms * 2^(attempts-1)`，`state='delayed', attempts, run_at=now+delay, failed_reason=NULL, cancelled=0, cancel_reason=NULL, progress_json, lease NULL`，返回 `{transition:"retrying", attempts, runAt}`。
- `cancelJob(db,{id,reason,now},retention)`：immediate；无行/`completed`/`failed` → `"already_finished"`；`active` → `cancelled=1, cancel_reason=COALESCE(cancel_reason, reason)` → `"requested"`；`waiting`/`delayed` → `state='failed', cancelled=1, cancel_reason=reason, failed_reason=CANCEL_REASON_PREFIX+reason, finished_at=now, lease NULL`（`attempts` 不变），裁剪 → `"removed"`。
- `retryJob(db,{id,now})`：immediate；无行或 `state !== 'failed'` → `"not_failed"`；否则重置 `state='waiting', attempts=0, stalled_count=0, cancelled=0, cancel_reason=NULL, failed_reason=NULL, result_json=NULL, progress_json=NULL, started_at=NULL, finished_at=NULL, run_at=now, lease NULL` → `"requeued"`（保留 id/name/data/max_attempts/backoff_delay_ms/created_at；不 prune）。
- `pruneJobs(db,{keepCompleted,keepFailed})`：对 `completed`/`failed` 分别按 `seq` 保留最新 keep 条（`keep<=0` 时删除该状态全部；SQLite 配置层禁止 keep<1，但 store 支持 keep 0）；只删 `ingest_jobs`；在 enqueue / recoverStalled / claimNext / complete / fail / cancel waiting 后调用。`retryJob` 不裁剪。

### 5.3 worker 与 JobHandle（`sqlite-backend.ts`）

- `startWorker`：创建 `ownerId = sqlite:<hostname>:<pid>:<uuid8>`；立即执行一次 `recoverStalled`，并每 `stalledIntervalMs` 扫描；运行 loop：`claimNextJob` → 无 job 时 `waitForWake(pollIntervalMs)`（本地 `emitter` 事件 `wake` 立即唤醒，或超时轮询）；有 job 调用 `processClaimedJob`。DB 错误经 `toWaitError`/`onError` 上报后继续循环（不杀 worker）。`WorkerHandle.waitUntilReady()` 在关闭后抛 `JobError(queue_closed)`；`close()` 幂等：设置 running=false、唤醒空闲等待、等待 `loopPromise`（当前 active job 完成/失败落盘）、清定时器/监听、把 closed 标记并 reject 所有 pending wait 为 `queue_closed`。
- `processClaimedJob`：`AbortController`；心跳定时器 `max(10, floor(lockDurationMs/2))` 调 `renewLease`，失败（0 行）或抛错处理：0 行 → `leaseLost=true` + `controller.abort("lease lost")` + `onError(JobError("Job <id> lease lost; discarding local attempt", {code:"queue_error", jobId}))`；异常去重上报 `onError`。取消 watcher：立即检查 + 每 `cancelPollIntervalMs` + 本地 `emitter` `cancel:<id>` 事件；`readCancelRequest` 非 owned → lease lost；`cancelled` → `controller.abort(cancelReason ?? DEFAULT_CANCEL_REASON)`；异常去重上报 `onError`。解析 `job.dataJson` 为 JSON（损坏时 `onError(JobError("... corrupt data JSON"))` 并把 `rawData=null` 交给 `executeIngestJob` → 永久 `invalid_job_data`）。调用 `executeIngestJob`，`onProgress` 执行 `updateJobProgress`（0 行视为 lease lost；DB 错误 `onError`）并 emit `job:<id>`。
- 结束后若 `leaseLost`：不写终态，直接 emit `job:<id>`（由 stalled 重排）。`completed`：`completeJob`；0 行 → `onError` "completed but lease was lost before persistence"；emit。`cancelled`：`failJob({cancelled:true, cancelReason: 从 failedReason 去前缀或默认, retryable:false})`；lost 时 `onError`；emit。其它失败：`failJob({cancelled:false, retryable: result.retryable})`；lost 时 `onError`；emit。
- `snapshot(id)`：无行 → `{id, state:"unknown", attemptsMade:0, maxAttempts:0, progress:null, result:null, failedReason:null, cancelled:false}`；有行：`progress=parseProgress(row.progressJson)`（null 保留 null）、`result` 仅 completed 解析、`failedReason` 仅 failed、`cancelled = state==='failed' && (row.cancelled || failedReason startsWith prefix)`、`attemptsMade=row.attempts`、`maxAttempts=row.max_attempts`。
- `wait(id,opts)`：先 `assertNotClosed`（open 检查在 `JobHandle` 层）；监听本地 `job:<id>` 事件 + 每 `pollIntervalMs` 轮询（首次立即检查），并加入 backend waiters（close 时 reject `queue_closed`）。每次 `check` 读取行：无行 → `job_not_found`；`deliverProgress` 按 JSON 去重并调用 `onProgress`（抛错则 reject 该错误并清理）；completed → resolve `parseIngestReport`；failed → cancelled 判定后 reject `JobError(job_cancelled|job_failed, {jobId, attemptsMade: row.attempts, retryable:false})`。`timeoutMs` 定时 reject `wait_timeout`（retryable true）并清理监听；不取消 job。并发/重复 wait 各自独立订阅。
- `submit`：返回 id（`request.jobId ?? autoJobId()`），`enqueueJob`；若 created 则 emit `wake`；emit `job:<id>`。
- `cancel(id,reason?)`：`cancelJob`；outcome `removed` emit `wake`+`cancel:<id>`+`job:<id>`；`requested` emit `cancel:<id>`+`job:<id>`。
- `retry(id)`：`retryJob`；`requeued` emit `wake`+`job:<id>`。
- `close()`：若已有关闭 promise 返回它；设置 closed；reject waiters `queue_closed`；若有 worker 调 `closeWorker`；若 `workerStarting` 等进行中的启动并关闭 handle；移除 listeners；抛第一个错误（包装 `JobError`）。

### 5.4 语义要点/差异

- SQLite 状态只产出 `waiting|delayed|active|completed|failed|unknown`；`paused/prioritized/waiting-children` 仅 BullMQ 可能出现。
- SQLite waiting 取消后行是 `failed + cancelled`（不是物理删除），`snapshot` 立即可见且可 `retry()`；BullMQ waiting 取消是 `remove()` + 取消标记，`snapshot` 为 `unknown + cancelled:true`（靠标记）。
- SQLite 无事件流持久化，因此 `keepCompleted`/`keepFailed >= 1`；被裁剪 job 的 wait 可能在跨进程轮询时得到 `job_not_found`（默认 1000 足够）。
- SQLite `cancelPollIntervalMs`/`pollIntervalMs` 同时承担本进程事件唤醒 + 跨进程轮询；本地 `onProgress` 通过 `job:<id>` 事件即时回调并去重。
- SQLite 队列行与 canonical 同库；`Db` 由 `Rag` 持有，backend 关闭时不关闭 `Db`（由 `Rag.close()` 在 queueService 之后关闭）。

## 6. BullMQ driver（可选）

### 6.1 Redis 连接（`redis.ts`）

- `createProducerConnection`（Queue 提交/snapshot/wait 初始/cancel/retry）：`lazyConnect:true, enableOfflineQueue:false, maxRetriesPerRequest:1, connectTimeout:connectTimeoutMs, retryStrategy(times)=min(250*2^min(times-1,4),5000)`。
- `createConsumerConnection`（Worker/QueueEvents）：`lazyConnect:true, enableOfflineQueue:true, maxRetriesPerRequest:null`，同 retryStrategy。
- 两个工厂都监听 `error`（缓存 last error 并调用传入 `onError`）；`ensureRedisReady(connection,{timeoutMs,label})`：已 `ready` 直接返回；否则等待 `ready`/`end`/超时（并主动 `connect()`），失败 → `JobError(code="redis_unavailable", retryable:true, message "Redis unavailable for <label> after <ms>ms")`。
- `toQueueError(error, action)`：已是 `AyakaRagError` 原样；沿 `code/name/message/cause` 链（最多 6 层）识别 `ECONNREFUSED/ECONNRESET/ETIMEDOUT/EPIPE/ENOTFOUND/EHOSTUNREACH/ECONNABORTED/NR_CLOSED/CONNECTION_BROKEN/MaxRetriesPerRequestError` 与 `connection is closed|stream isn't writeable|max retries per request|connect timeout|econnrefused|econnreset|epipe|redis is not ready` → `JobError(redis_unavailable, retryable:true)`；其它 → `JobError(queue_error, retryable:false)`；消息截断 500。`closeRedisConnection`：ready 时 `quit()`，失败 `disconnect()` 并抛 `JobError`；非 ready 直接 `disconnect()`。
- 日志脱敏：`sanitizeErrorMessage` 将文本中的 `redis(s)://...` 替换为 `<redacted>`并单行截断 500；`defaultQueueErrorLogger` 写 `[ayaka-rag queue] ...` 到 stderr。

### 6.2 Backend 行为（`bullmq-backend.ts`）

- 懒创建 producer connection；先 `ensureRedisReady` 再构造 `Queue(queueName,{prefix,connection})`（避免 BullMQ `RedisConnection` 初始连接失败后 `initializing` 永久 rejected，导致 Redis 恢复后仍报 Connection is closed）；QueueEvents 懒创建自己的 consumer connection/`QueueEvents(queueName,{prefix,connection})` 并 `waitUntilReady()`，使用 single-flight promise 共享并发创建、创建前后检查 closed 并在关闭时等待/清理在途创建；错误监听转发默认 logger（队列级）/worker onError；任何 Redis 不可达映射 `JobError(redis_unavailable)`。
- `submit`：`ensureQueueReady` → `queue.add("ingest", {version:1, paths, force}, buildBullJobOptions(queueConfig,{jobId}))`；options：`attempts`、`backoff:{type:"exponential", delay:backoffDelayMs}`、`removeOnComplete: keepCompleted===0 ? true : {count:keepCompleted}`、`removeOnFail: keepFailed===0 ? true : {count:keepFailed}`、可选 `jobId`；job 返回值 id 非字符串 → `JobError(queue_error)`。`jobId` 去重/被移除后重用由 BullMQ 语义决定。
- `snapshot(id)`：`queue.getJob(id)`；不存在或 `job.getState()==="unknown"` → 读取取消标记 `GET ${prefix}:${queueName}:cancel:${id}`，返回 `{id,state:"unknown",attemptsMade:0,maxAttempts:0,progress:null,result:null,failedReason:null,cancelled: marker!==null}`。否则 `progress=parseJobProgress(job.progress)`（number `0`/null/undefined → null，非法对象 → `JobError(queue_error)`）、`result = state==="completed" ? parseIngestReport(job.returnvalue) : null`、`failedReason = state==="failed" ? (job.failedReason ?? "") : null`、`cancelled = failedReason?.startsWith(CANCEL_REASON_PREFIX) ?? false`、`attemptsMade=job.attemptsMade ?? 0`、`maxAttempts=job.opts.attempts ?? 1`。
- `wait(id,opts)`：Promise 内部 ensureQueueReady + ensureQueueEvents，监听 QueueEvents `completed/failed/removed/progress`（过滤 jobId），并登记到 close waiters；设 timeout（`wait_timeout`, retryable true）；先查当前 job 终态/不存在，再每 **1000ms** 兜底轮询 job 状态/取消标记（此 1s 是硬编码，不受 `pollIntervalMs` 控制，BullMQ 禁止配置该字段）。完成 → resolve `parseIngestReport`；取消前缀或 removed 且标记存在 → `JobError(job_cancelled, attemptsMade)`；failed 非取消 → `JobError(job_failed, attemptsMade)`（`settleFromJob` 在 `getState()` 判定 completed/failed 后重新 `queue.getJob` 取最新 returnvalue/attemptsMade/failedReason，避免竞态读到旧快照；取消消息不暴露内部前缀）；job 缺失且无标记 → `JobError(job_not_found)`；多路事件与初始状态用 `settled` 去重。`onProgress` 解析 QueueEvents progress 数据（解析失败记 logger 并忽略该事件）并按 JSON 去重回调，初始检查/终态 `settleFromJob`/1s 轮询也对当前 job 的 `progress` 调用 `deliverProgress`（已终态 job 后调 `wait({onProgress})` 仍收到最终进度），抛错 reject 该错误；`close()` 时 reject `queue_closed`。
- `cancel(id,reason?)`：`queue.getJob` 无/非期望状态 → `"already_finished"`；`waiting/delayed/paused/prioritized` → `SET key reason EX 86400`（reason 为空用默认）→ `job.remove()` 成功 `"removed"`；remove 抛错 → 重读状态：active → `"requested"`（保留标记）；completed/failed/unknown → `DEL` 标记并返回 `"already_finished"`；其它错误 → `JobError(queue_error)`；`active` → `SET marker` → `"requested"`；其它状态 `"already_finished"`。
- `retry(id)`：无 job 或状态非 `failed` → `"not_failed"`；failed → `DEL cancelKey` + `job.retry("failed", {resetAttemptsMade: true})` → `"requeued"`；错误包装为 `JobError`。
- `startWorker(opts)`：幂等（已有 runtime 返回同 handle；并发启动共享 `workerStarting` promise，失败后清空可重试）；`ensureQueueReady` 后 `queue.setGlobalConcurrency(1)`；创建 consumer connection 并 `ensureRedisReady`；`new Worker(queueName, processor, {connection, prefix, concurrency:1, lockDuration:lockDurationMs, stalledInterval:stalledIntervalMs, maxStalledCount:maxStalledCount})`；`worker.on("error", onError)`；`await worker.waitUntilReady()`；启动失败关闭 worker/连接并抛 `JobError`。handle `waitUntilReady()`：已关闭 → `JobError(queue_closed)`，否则 `createdWorker.waitUntilReady()` 包装错误；`close()` 幂等：标记 closed，`await worker.close()`（优雅等当前 job），关闭连接，抛首个错误。
- **processor**：每次 job 创建 `cancelController`，`combined = AbortSignal.any([bullSignal, cancelController.signal])`（bullSignal 缺失则用 cancelController.signal）；每 `cancelPollIntervalMs` 轮询 `GET cancelKey`（启动立即一次），标记存在则 `trigger(value || DEFAULT_CANCEL_REASON)`；`onProgress` 串行链式 `job.updateProgress(progress)`，失败 `onError(toQueueError(...))` 且不终止 job；调用 `executeIngestJob`（`signal: combined`、`rawData: job.data`、onProgress、onError）；等待 progressChain；结果：
  - `completed` → return `report`（BullMQ 写入 returnvalue）；
  - `cancelled || !retryable || (combined.aborted && cancelReason !== undefined)` → `throw new UnrecoverableError(result.failedReason)`（不重试；取消 failedReason 带 `AyakaJobCancelled: ` 前缀）；
  - 其它可重试失败 → `throw new Error(result.failedReason)`（BullMQ attempts/backoff 重试）。
  - 失败但非取消：在抛普通错误/不可恢复错误前用 `GETDEL cancelKey` 原子消费迟到的取消标记；若存在则改抛 `UnrecoverableError("AyakaJobCancelled: " + reason)`（取消请求不因 retryable 失败竞态丢失）；无标记且 `retryable` 为 true 时保留 marker（`keepCancelMarker=true`，finally 不 DEL），使后续重试 attempt 能观察到取消；
  - `finally`：停止轮询；仅当 `!keepCancelMarker` 时 `DEL cancelKey`（失败 `onError`，不掩盖原错误）。
- `close()`：设置 closed；reject 所有 waiters `queue_closed`；依次等待/关闭 worker runtime（graceful）、进行中的 workerStarting、在途 `queueEventsPromise`（忽略其 `queue_closed`）、QueueEvents、Queue、queueEventsConnection、producerConnection；每步收集第一个错误并抛 `JobError`；幂等。

### 6.3 差异总表（SQLite vs BullMQ）

| 维度 | SQLite（默认） | BullMQ（可选） |
| --- | --- | --- |
| 队列存储 | `ayaka.sqlite3.ingest_jobs`（schema v2，同库独立表） | Redis key（`prefix:queueName:*`） |
| 状态集合 | `waiting/delayed/active/completed/failed/unknown` | 以上 + `paused/prioritized/waiting-children` |
| waiting 取消后 snapshot | `state:"failed", cancelled:true`（行保留） | `state:"unknown", cancelled:true`（job 被 remove，标记保留至 TTL/清理） |
| 取消通道 | 行内 `cancelled/cancel_reason` + 本地 emit + `cancelPollIntervalMs` 轮询 | Redis key `${prefix}:${queueName}:cancel:${id}` TTL 86400 + `cancelPollIntervalMs` 轮询；finally DEL |
| 重试/退避 | `failJob` 持久化 `attempts/delayed/run_at`（delay*2^(attempts-1)） | BullMQ `attempts` + exponential `backoff`（普通 Error）；永久/取消 `UnrecoverableError` |
| stalled | lease 过期 + `recoverStalled` 扫描/claim 内回收；超过 `maxStalledCount` → failed（STALLED_FATAL_REASON） | BullMQ lock 过期 + stalled checker，超过 `maxStalledCount` 失败 |
| 单写者 | `BEGIN IMMEDIATE` + 有效 active 行检查；队列级单 active | Worker `concurrency:1` + `queue.setGlobalConcurrency(1)` |
| 等待/进度 | 本地事件立即唤醒 + `pollIntervalMs` 轮询；进度落 `progress_json` | QueueEvents（Redis Streams）+ 初始检查 + 1s 兜底轮询；进度 `updateProgress` |
| 保留 | `keepCompleted/keepFailed >= 1`（裁剪行，按 seq） | 允许 0（`true` 立即移除）；≥1 → `{count:n}` |
| `pollIntervalMs` | 支持（默认 500） | 不支持（配置即 `ConfigError`） |
| Redis 依赖 | 无 | 必需（`redis.url`），Redis 故障 `JobError(redis_unavailable, retryable:true)` |
| 持久化/事实源 | 与 canonical 同 SQLite 文件（可备份） | Redis 需 AOF/RDB/noeviction；仅队列，不是事实源 |

## 7. 单写者与写锁（两 driver 共用）

- 队列层：SQLite 单 active 检查 + BullMQ global concurrency 1 限制同队列同 KB 仅一个 job 消费。
- 引擎层：`IngestionEngine.addDocuments` 每次执行都 `new IngestWriteLock(dataDir).runExclusive("ingest-engine", ...)`，锁路径 `<dataDir>/.ingest.lock`。
- 协议：创建 dataDir（失败 `StorageError(code="lock_error")`）；写临时文件 `<dataDir>/.ingest.lock.<pid>.<token>.tmp`（`flag:"wx"`，JSON `{token,pid,hostname,owner,acquiredAt}`）；`link(temp, lockPath)` 原子发布（EEXIST 时处理 existing）；最多 2 次尝试；清理临时文件（ENOENT 忽略）；若仍失败读锁内容抛 `IngestLockedError(owner info)`。
- existing 处理：文件内容不可解析/不完整 → `IngestLockedError(code="ingest_locked", retryable:false, message "...unreadable or corrupt; refusing to steal")`；不同 hostname → `IngestLockedError("...held by another host ... refusing to steal")`（不抢占）；同 hostname 用 `process.kill(pid, 0)` 判断存活（ESRCH 死、EPERM 活）：存活 → `IngestLockedError("...held by <owner> (pid ..., acquired ...)")`；死亡 → `quarantineAndRemoveLock(expectedToken)` 原子 `rename(lockPath, quarantinePath)` 后校验 quarantine 内 token：匹配则删 quarantine 并重试 link；若 token 已被新 owner 替换（read→rename TOCTOU）则 `link(quarantine, lockPath)` 恢复并返回 mismatch 重试；三次方冲突保留 quarantine 并抛 `StorageError(lock_error)`；不发生对他人锁的 read-then-unlink。
- 释放：`quarantineAndRemoveLock(ownToken)`（rename 到 quarantine 后校验 token）；文件消失 → `StorageError(code="lock_release_failed")`；token 不匹配 → 恢复原锁并抛 `StorageError(code="lock_release_failed", message含 token mismatch)`；匹配则删除 quarantine；`runExclusive` 保证 action 抛错时仍尝试释放，action 错误优先于释放错误；成功不留锁/临时文件。
- worker：`IngestLockedError` 经 `classifyJobError` 为 retryable=true，SQLite/BullMQ 都按重试退避，不丢 job；引擎直接调用/测试中第二写者立即抛 `IngestLockedError`。仅单主机共享 dataDir；跨主机拒绝（不提供分布式锁）。

## 8. IngestEngine 重构（内部）

`IngestionEngineOptions`：`store, artifacts (需 readonly dataDir), parser, embedder.embed(texts,{signal?}), vectorStore, embeddingModel, embeddingNormalize, parseConcurrency (default 2), embedBatchSize (= embedding.batchSize default 8), upsertBatchSize (default 256)`。`addDocuments(paths, opts: AddDocumentsOptions)` 是内部 API（worker 与 engine 单测调用）；`AddDocumentsOptions = {force?, progress?: (event: IngestEvent)=>void, signal?: AbortSignal}`；校验 paths/options（非法 `InvalidArgumentError`，signal 必须 AbortSignal-like，数字并发/批大小正）。

1. **写锁**：`lock.runExclusive("ingest-engine", () => runIngest(rawPaths, opts))`。
2. **发现**：复用 `validateInputPaths`；`discover` 对每个输入 `path.resolve` 去重；`stat` 失败 `InvalidArgumentError`；目录递归（跳过以 `.` 开头的条目，保持 Slice 1a 语义），文件按路径排序；目录内仅保留 `parser.supports` 为 true 的文件（不支持目录文件跳过）；显式输入不支持文件记为 failed item（stage discover, code unsupported_source）；非普通文件/目录 `InvalidArgumentError`；空输入产生 discover total=0 空报告（`indexVersion = manifest?.indexVersion ?? null`）。
3. **波次**：`runIngest` 入口 `throwIfCancelled`、`assertIndexCompatible`（manifest 不兼容在解析前 `IndexNotReadyError(index_stale)`）；`discover` 后 emit `discover`；按 `parseConcurrency` 条目切片 `wave = entries.slice(waveStart, waveStart+parseConcurrency)`；波内 source 条目用 `pMap(..., {concurrency: parseConcurrency, signal: internalAbortController.signal})` 并发解析（readFile → sha256 → documentId → `parser.fingerprint` → 已存在同 hash 且 !force 且 fingerprint/normalizerVersion 匹配 → skipped，不调用 parse → `parser.parse(source,{cacheDir, signal: controller.signal})`）；单文件 `ParserError` 捕获为 failed outcome 继续；非 ParserError abort 当前内部 controller 并抛出（当前波未提交文档不提交，后面波次不执行；之前已提交波次/文档保持）；外部 signal abort → 抛 `IngestCancelledError`（不记 failed item）。每波解析结束后按发现顺序处理：failed item 记录、skipped item（`status:"skipped", reason:"already_ingested", cacheHit:true`）、parsed item 进入 `processDocument` 并提交；每项前检查 `throwIfCancelled`。
4. **单文档 streaming**（`processDocument`）：
   - `chunkBlocks`；`artifacts.saveSource`；构建 Document；`pageCount/blockCount/cacheHit`。
   - chunks 为空：`saveImageAssets`；`commitDocument({... chunks: []})`（沿用已有 manifest embedding dimension 或 0）；`cleanupOldChunks`；emit `skipped`；返回 item `{status:"skipped", reason:"no_chunks", chunkCount:0,...}`。
   - chunks > 0：记录旧 chunks 的 `(chunkId, vectorHash=sha256(embeddingText))` 集合 `oldKeys`；`pendingRecords=[]`、`upsertedRefs=[]`（只存 `{chunkId, vectorHash}` 轻量引用，不保留 vector 数组）、`dimension=null`。
     - 按 `embedBatchSize` 循环：检查 abort；`await embedder.embed(batch.map(c=>c.embeddingText), {signal: controller.signal})`；`validateEmbeddingVectors` 校验数量等于 batch、每行非空数组、所有值为有限 number、批内/跨批维度一致（否则 `EmbeddingError(invalid_response|dimension_mismatch, retryable:false)`）；首批记录 dimension，若已有 manifest 且 `counts.chunks>0` 则 `assertManifestCompatible(..., embeddingDimension: dimension, requirePositiveDimension: true)` 在 ensureCollection/upsert 前 fail fast `IndexNotReadyError(index_stale)`；仅首批调用一次 `vectorStore.ensureCollection({name: collection ?? name, dimension, distance:"cosine"})`；`buildRecords`（chunkId, vectorHash, vector, payload 同 Slice 1a）push pending；emit `progress {stage:"embed", completed: min(offset+batch.length,total), total}`；while pending.length >= upsertBatchSize：检查 abort；splice 一批 → `vectorStore.upsert` → push `{chunkId, vectorHash}` 到 `upsertedRefs` → emit `progress {stage:"upsert", completed: upsertedRefs.length, total}`。
     - 循环后按 upsertBatchSize 刷新剩余 pending（每次先-check abort）；若 `dimension===null` 抛 `EmbeddingError(invalid_response)`；`saveImageAssets`；`commitDocument({... chunks: all, embedding:{model,normalize,dimension}})` 单事务写入 canonical/FTS/manifest。
     - catch：计算 `newOnly` = `upsertedRefs` 中不在 `oldKeys` 且按 `(chunkId, vectorHash)` 去重的记录；若有则 `vectorStore.delete(...)`；delete 失败抛 `VectorStoreError(code:"cleanup_failed", retryable:false, cause: originalError)`（不掩盖原错误）；否则若外部 signal aborted 或 `IngestCancelledError` → 抛取消（保留原 `IngestCancelledError` 或 `new IngestCancelledError("Ingestion cancelled",{cause: signal.reason})`）；否则原样抛（覆盖 embed/upsert/commit/进度回调错误）。
     - 成功后 `cleanupOldChunks(documentId, commit.oldChunks, new Map(new chunks→vectorHash))`：删除旧 canonical 中 `(chunkId,vectorHash)` 不在新集合中的点；失败抛 `VectorStoreError(cleanup_failed, retryable:false)`；emit file done；返回 `ingested` item。
5. **Abort 检查点**：入口/每次 `throwIfCancelled`（波次/文档/embed 批前后/upsert 前/commit 前）；parser 与 embed 收到内部 controller signal（外部 signal abort 会转成 controller abort）；外部 abort 导致的 `ParserError(aborted)` 映射 `IngestCancelledError` 而非 failed item；已提交文档保留。
6. **锁**：见 §7，异常/取消后仍释放。

## 9. CLI

- `src/cli.ts` 首行 `#!/usr/bin/env node`；`package.json` `bin: {"ayaka-rag":"./dist/cli.js"}`；不导出到 `src/index.ts`，但导出 `parseCliArgs`/`runCli`/`CliUsageError`/依赖类型供单测注入。
- 解析（`node:util parseArgs`, `allowPositionals:true`, strict）：支持 `--config <path>`、`--config=<path>`、`--help`/`-h`；`--help` 在任意位置优先返回 help；只接受单个位置参数 `worker`；缺命令/未知命令/缺配置/空白配置/未知选项/额外位置参数 → `CliUsageError`，`runCli` 写 stderr `error: <msg>\n\n<USAGE>` 并返回 **2**。
- 执行：读取文件（默认 `readFileSync`）+ `JSON.parse`；文件不可读/JSON 非法/非 plain object（数组/null/原始值）→ 单行错误退出 **1**（`failed to load config <path>: ...` 或 `config file <path> must contain a JSON object`）；`openRag(config)`（默认 `Rag.open`）；`startWorker({onError: error => stderr("error: ...\n")})`；等待首个 `SIGINT`/`SIGTERM`（默认 `process.once`，unsubscribe 在 finally 清理）；收到信号打印 `received <SIG>, shutting down worker...`，`await rag.close()`，返回 **0**；任何打开/启动/关闭错误打印 `error: <message>`（单行、截断 ≤500）返回 **1**；`startWorker` 失败时若已打开 Rag 会 try-close（关闭错误单独打印，不掩盖原错误）。
- `isMain` 判定使用 `pathToFileURL(process.argv[1]).href`；入口 `runCli(...).then(code => process.exitCode = code, err => { stderr(...); process.exitCode = 1 })`（不调用 `process.exit`）。
- `--help` 输出 usage，退出 **0**；CLI 仅 `worker --config <path>` 与 `--help`。

## 10. 文件与测试地图

**实现文件**
- `src/queue/{constants,job-data,progress,worker-core,queue-backend,job-handle,sqlite-store,sqlite-backend,redis,bullmq-backend,queue-service,logging}.ts`
- `src/storage/write-lock.ts`、`src/ingestion/paths.ts`、`src/cli.ts`
- 修改：`src/config.ts`、`src/models.ts`、`src/errors.ts`、`src/client.ts`、`src/index.ts`、`src/ingestion/engine.ts`、`src/storage/migrations.ts`、`src/storage/artifacts.ts`（`readonly dataDir`）、`package.json`（`bullmq@^6.9.2`、`ioredis@^6.2.0`、`bin`）、`pnpm-lock.yaml`、`scripts/verify-package.mjs`

**默认测试（无 Redis）**
- `tests/unit/queue-contracts.test.ts`：job data/jobId/paths/options 严格校验、`buildBullJobOptions`、tracker、progress/report guard、`executeIngestJob` 分类/取消/进度回调错误。
- `tests/unit/sqlite-queue-store.test.ts`：真实临时 SQLite 双连接；enqueue 去重、单 active claim、backoff/max attempts、永久/取消 fail、stalled 计数/失败、claim 内回收、progress、waiting/active cancel、retry 重置、retention。
- `tests/unit/sqlite-queue.test.ts`：真实 `Rag` 默认配置端到端（FakeEmbeddingServer 真实 HTTP + FakeParser/FlakyVectorStore）：持久化/reopen/进度/幂等跳过、空 job、重试退避、永久失败/retry/partial ParserError、waiting/active 取消与 retry、lease 过期恢复、双 Rag 单写者、优雅关闭/retention、损坏 payload `JobError(queue_error)`。
- `tests/unit/queue-failfast.test.ts`：默认 sqlite 配置/校验组合（`missing_redis`、sqlite+redis、bullmq+pollIntervalMs、sqlite keep<1）、默认 sqlite 不连 Redis/`addDocuments` 不存在/输入校验/close 后拒绝、BullMQ 指向 down Redis 的 `redis_unavailable` fail fast 与 close 有界。
- `tests/unit/write-lock.test.ts`：创建/释放/清理临时文件、第二写者 `IngestLockedError(owner)`、action 错误仍释放且优先、同主机死 PID 回收、异主机/损坏拒绝、token 变化不删除、action 错误优先于 release 错误。
- `tests/unit/cli.test.ts`：parse 参数/help/错误、runCli help 0/参数错 2/配置或 open/startWorker/close 失败 1/stderr 截断、startWorker 失败关闭 Rag、SIGTERM/SIGINT 优雅关闭与 onError、监听清理。
- `tests/unit/ingestion-engine.test.ts`：既有覆盖 + 17 chunks 分批时间线/进度、跨批维度不一致、波次解析（2 并发、后波次等前波次 commit）、后波次崩溃保留前波次、AbortSignal 取消清理/释放锁、解析中外部 abort→`IngestCancelledError`、并发写锁冲突、options/signal 校验。
- `tests/unit/sqlite-store.test.ts`：迁移测试覆盖新库 user_version=2 + `ingest_jobs`、v0→v2、v1→v2 保留 canonical、v>2 `schema_mismatch`、失败回滚与非法 migration。
- `tests/unit/rag-facade.test.ts` / `tests/integration/fake-e2e.test.ts`：`addDocuments` 已移除，改为 `startWorker` + `submitDocuments` + `wait`；`submitDocuments` 预检 stale manifest 仍 `IndexNotReadyError`；关闭后调用拒绝。
- 静态/打包：`tests/unit/{package-deps,no-llm-deps,scope-guards,generic-boundaries}.test.ts`（10 运行时依赖、无 LLM、只允许 `redis.ts`/`bullmq-backend.ts` import bullmq/ioredis、无 `addDocuments` 导出/方法、不导出 `AddDocumentsOptions`）；`scripts/verify-package.mjs`（打包解包加载、NOTICE、新导出、`addDocuments===undefined`、`bin`/shebang/`dist/cli.js --help`）。
- **Gated Redis 集成**：`tests/integration/queue.integration.test.ts`（`AYAKA_INTEGRATION=1` + `AYAKA_REDIS_URL`，真实 Redis + BullMQ driver parity/取消标记/断连恢复/stalled/单写者/keep=0/多 KB）与 `tests/fakes/redis-proxy.ts`（本地 TCP 代理断开/恢复）。（历史验证记录保留在本地过程日志，不随仓库提交。）

## 11. 已知限制与回滚

- 无持久 embedding 缓存（sourceHash 跳过 + MinerU parse cache + 确定性 ID/内容寻址点已覆盖重试幂等）；无吞吐/延迟/内存基准、Prometheus/OTel 指标。
- 一个 job 是一个 batch，无 FlowProducer 每文件子 job、优先级/限流/调度器；CLI 仅 `worker --config` 与 `--help`；无 `WorkerHandle.close({force})`。
- 无自动 Qdrant 孤儿点对账/全库重建；崩溃发生在 Qdrant upsert 后、SQLite commit 前可能留下内容寻址孤儿点（重试同文档会覆盖，查询侧按 Slice 1a vectorHash/canonical 校验语义忽略/报 stale）。
- SQLite 队列要求 `keepCompleted/keepFailed >= 1`；保留窗口过小可能使跨进程 `wait()` 得到 `job_not_found`（默认 1000 足够）。SQLite/所有 driver 仅支持单主机共享 dataDir；多主机/跨主机共享卷不支持。
- BullMQ 允许 keep=0 但移除后 `snapshot` 为 unknown、无法 `retry()`；`wait()` 对已完成并已移除的 job 依赖事件，可能 `job_not_found`。BullMQ 取消等待中 job 的 snapshot 为 `unknown + cancelled:true`（标记 TTL 86400s）。
- Redis 故障：producer `submitDocuments/startWorker` fail fast `redis_unavailable`；运行中断连由 consumer 重连 + onError 上报；Redis 数据丢失仅丢队列，不丢 canonical/artifacts。
- Schema v2 回滚：旧代码无法打开 v2（`schema_mismatch`）；停止进程后恢复备份，或手工 `DROP TABLE ingest_jobs`、删除两索引并 `PRAGMA user_version=1`（丢弃 job 行，canonical 保留）；不自动降级。
- 迁移/验证状态：历史记录；当前实现与验证见 `docs/dev/design/ingest-queue.md`、`docs/dev/testing.md`。
