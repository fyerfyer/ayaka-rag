# 入库任务与自动持久化（SDK 内置 SQLite 队列）

ayaka-rag 是轻量、可嵌入的 RAG SDK：用户只配置 RAG 参数（`embedding`/`mineru`/`qdrant`/`retrieval`/`ingest`），调用 `Rag.open()`、`submitDocuments()`、`search()`、`status()`、`close()`（以及文档生命周期/回解/修复 API `listDocuments/getDocument/deleteDocuments/getTable/getMedia/repairIndex`）。入库任务默认持久化在 `<dataDir>/ayaka.sqlite3` 的 `ingest_jobs` 表（schema v4），由完全自动的进程内 worker 执行；**不需要也不提供**公开 worker API/配置、独立 worker 进程、CLI、队列 driver 选择或自定义任务 ID。`Rag.open` 不联网、不启动 worker、不创建定时器；首次 `submitDocuments()` 懒启动内部 worker。

> 公开 API 不提供 `Rag.addDocuments`。入库唯一公开入口是 `submitDocuments()` + `JobHandle`（`snapshot/wait/cancel/retry`）。`JobHandle` 只能由 `submitDocuments()` 返回，直接 `new JobHandle(...)` 会抛 `InvalidArgumentError`（constructor 需内部 token）。`JobHandle.id` 为内部自动生成的 `job-<uuid>`（只读），不接受用户指定或用于跨重启取回句柄。

## 1. 快速上手

### 1.1 最小配置

```ts
import { Rag } from "ayaka-rag";

const rag = await Rag.open({
  dataDir: "./kb",
  language: "en",
  embedding: {
    endpoint: "https://embedding.example.com/v1/embeddings",
    model: "bge-m3",
  },
  mineru: { baseUrl: "https://mineru.example.com" },
  qdrant: { url: "https://qdrant.example.com", collection: "ayaka_chunks" },
});

try {
  const handle = await rag.submitDocuments(["docs/"], {
    // force: false, // 默认 false；true 时强制重新解析/替换
  });
  console.log(handle.id); // 例如 job-3f2a9c01-...（内部自动 ID）

  const report = await handle.wait({
    timeoutMs: 60_000,
    onProgress: (progress) => {
      console.log(progress.stage, progress.percent, progress.currentPath);
    },
  });
  console.log(report.total, report.ingested, report.skipped, report.failed);

  const result = await rag.search("what is the refund policy?", { topK: 5 });
  console.log(result.hits, result.context);
} finally {
  // 宿主在退出前显式优雅关闭；可放在 SIGINT/SIGTERM 处理器中
  await rag.close();
}
```

- `Rag.open` 校验配置、加载语言资源、获取独占实例锁 `<dataDir>/.rag.lock`、打开/迁移 SQLite、构造 adapters 与内部队列对象；不发起网络请求、不启动 worker/timers。
- `submitDocuments(inputs, opts?)`：接受文件/目录路径字符串、带 `metadata` 的路径对象 `{ path, metadata? }`、内存字节对象 `{ data: Uint8Array, filename, mimeType?, metadata? }` 或混合数组（空数组产生 no-op job；同批重复 `memory:<filename>` 在 staging 前拒绝）。严格校验输入与扁平 `UserMetadata`（key `^[A-Za-z0-9_.-]{1,64}$`、最多 32 keys、value string≤1000/finite number/boolean；提交中允许空 metadata `{}`）与选项（仅 `force?: boolean`，未知选项抛 `InvalidArgumentError`），非法输入 fail fast 且不创建 staging/job → 已有 manifest 与当前 embedding model/normalize/`maxInputChars`/`queryPrefix`/`documentPrefix`、chunking、vectorStore 不兼容时抛 `IndexNotReadyError(code="index_stale")` 且不入队 → 懒启动内部 worker（幂等）→ 字节输入原子 staging 到 `<dataDir>/cache/submissions/<uuid>/<sanitizedFilename>`（逻辑 `sourcePath` 为 `memory:<filename>`）→ 写入 `ingest_jobs`（自动 ID `job-<uuid>`）→ 返回 `JobHandle`（只能由 submitDocuments 返回）。不提供 URL 输入/下载。
- `JobHandle.snapshot()` / `wait({ timeoutMs?, onProgress? })` / `cancel(reason?)` / `retry()` 见下文。
- 关闭后再调用 `Rag` 或 `JobHandle` 方法抛 `AyakaRagError(code="closed")`。

### 1.2 显式生命周期与优雅关闭

```ts
const shutdown = async () => {
  await rag.close(); // 幂等；可重复调用
  process.exit(0);
};
process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());
```

- `Rag.close()` 幂等：先置 closed 拒绝新调用（`AyakaRagError(code="closed")`），停止内部 worker 认领新任务、等待当前 active job 完成/失败并落盘，同时拒绝所有 pending `wait()` 为 `JobError(code="queue_closed")`；再等待所有在途 `search()`/`status()`/`deleteDocuments()`/`repairIndex()` 排空（各自结果/错误仍返回原调用方），随后依次关闭 parser、vectorStore、embedder、SQLite，并释放 `.rag.lock`。每个清理步骤都会尝试执行，抛第一个错误。无 signal 的慢 search 会延长 close；检索取消与关闭细节见 [retrieval.md](retrieval.md)。
- 库不注册进程退出自动钩子，也不提供 force 关闭选项。进程被强杀时，未完成 active 任务依赖 lease/stalled 恢复；未被 worker 认领的 `waiting`/`delayed` 任务保留在 `ingest_jobs`。
- 关闭后释放 `.rag.lock`，可以再次 `Rag.open` 同一 `dataDir`。

## 2. 单 dataDir 单 Rag 实例

同一 `dataDir` 同时只允许一个存活的 `Rag` 实例：

- `Rag.open` 原子获取 `<dataDir>/.rag.lock`（临时文件 + `link` 原子创建；内容 `{token, pid, hostname, owner, acquiredAt}`），持有至 `Rag.close()`。
- 已有存活实例（同进程或同主机另一进程）时，第二次 `Rag.open` fail fast 抛 `RagLockedError(code="rag_locked")`，`error.owner` 含占用者信息 `{pid?, hostname?, owner?, acquiredAt?}`；不修改数据库/不创建坏状态/不泄漏资源。
- 同主机死 PID 的残留锁可安全回收；异主机持有或损坏的锁内容拒绝抢占，同样抛 `RagLockedError`。
- `Rag.open` 在取得锁后的构造失败会清理已创建资源并释放锁。
- 这与写入锁 `<dataDir>/.ingest.lock`（保护 `IngestionEngine.addDocuments`、`deleteDocuments` 与 `repairIndex` 串行执行）是两个独立文件：`.rag.lock` 管实例独占，`.ingest.lock` 防止并发写入/删除/修复/直接引擎调用冲突；同主机死 PID 回收、异主机/损坏拒绝与 token 校验释放语义一致。
- 仅支持单主机单实例；不支持多主机共享 `dataDir` 或分布式锁。

## 3. 内部持久化、重开与恢复

- **Job 数据结构与最小化**：`ingest_jobs.data_json` 为 v2 `{ version: 2, force: boolean, entries: [{ sourceKey, readPath, filename, mimeType?, metadata, staged }] }`。路径输入 `sourceKey = readPath = path.resolve(path)`（目录保持 discover 展开并继承 metadata）；字节输入 `sourceKey = memory:<filename>`、`readPath = <staging path>`、`staged = true`。不保存文件内容/环境变量/secret；job data 会保存用户 metadata 与 staging 路径（metadata 不提供 secret 特殊保护，宿主不要把密钥放入 metadata）。`name` 固定为 `ingest`。
- **旧 v1 job data 兼容**：仍可读取旧 `{ version: 1, paths: string[], force: boolean }` job，解析为 entries（`sourceKey/readPath=path`、`filename=basename`、`metadata:{}`、`staged:false`）；未知版本/字段严格 fail fast（`invalid_job_data`）。
- **自动任务 ID**：每次 `submitDocuments()` 生成新的内部 ID `job-<uuid>`；没有自定义任务 ID、按 ID 去重或跨重启取回句柄的公开契约。极小概率的 UUID 碰撞按存储错误 fail fast（`JobError(code="queue_error")`），不会静默返回旧任务。
- **跨重启持久化**：job 行、状态、attempts、`max_attempts`、`backoff_delay_ms`、`run_at`、`progress_json`、`result_json`、`failed_reason`、取消标记、lease 信息均保存在 SQLite。
  - 关闭 `Rag` 后重开同一 `dataDir`：`Rag.open` 不启动 worker；未完成的 `waiting`/`delayed` job 保留，在下一次 `submitDocuments()` 懒启动内部 worker 时被消费（内部 worker 按 `run_at`/`seq` 顺序优先消费已就绪积压任务；尚未到期的 `delayed` 任务不会阻塞新的已就绪任务）。
  - 原 `JobHandle` 属于已关闭的 `Rag` 实例，重开/关闭后不可再用；SDK 不提供按任务 ID 找回旧句柄或跨重启调用 `retry()`。需要重放时重新 `submitDocuments()`：同路径同内容且 parser fingerprint/normalizerVersion 匹配的已提交文档跳过（`status:"skipped", reason:"already_ingested", cacheHit:true`），除非 `force:true` 或解析指纹/归一化版本变化；同路径内容变化会生成 `version+1` 新文档并清理旧版本（详见 `docs/user/documents.md`）；失败任务仍可在关闭前通过同一存活 `JobHandle.retry()` 重放。
  - 被中断/崩溃遗留的 `active` 行在 lease 过期后由 stalled 扫描恢复：下一次 worker 启动（下一次 `submitDocuments()`）时立即扫描一次，之后每 `stalledIntervalMs` 扫描一次，`claimNextJob` 事务内也会先回收过期 lease。
- **幂等性**：`Rag` 的 sourceHash 跳过、MinerU parse cache、确定性 document/chunk ID 与 Qdrant 内容寻址点保证重试/重放幂等；同路径内容更新按 `sourcePath` 版本替换，旧版本证据不会被再次检索到。

## 4. Job 状态、进度与结果

```ts
type JobState = "waiting" | "delayed" | "active" | "completed" | "failed" | "unknown";

interface JobSnapshot {
  id: string;
  state: JobState;
  attemptsMade: number; // 已失败执行次数
  maxAttempts: number;  // 内部固定 attempts（默认 3）
  progress: JobProgress | null;
  result: IngestReport | null; // 仅 completed 非 null
  failedReason: string | null; // 仅 failed 非 null
  cancelled: boolean;
}

interface JobProgress {
  stage: "queued" | "discover" | "parse" | "normalize" | "chunk"
       | "embed" | "upsert" | "commit" | "completed" | "failed" | "cancelled";
  completed: number; // 已完成文件数；completed 终态为 total
  total: number;     // discover 后条目总数；未 discover 前为 0
  percent: number;   // floor(completed/total*100)，total=0 为 0，completed 终态为 100
  currentPath?: string;
  stageCompleted?: number; // embed/upsert 当前文件批完成量
  stageTotal?: number;     // embed/upsert 当前文件批总量
}
```

- `JobState` 只包含 SQLite 实际产出的值；`unknown` 表示该内部 ID 的行不存在（不存在或已被 retention 裁剪）。
- `JobSnapshot` 不包含 `queueName` 等队列实现字段。
- `wait({ timeoutMs?, onProgress? })`：
  - 完成 resolve `IngestReport`；失败 reject `JobError(code="job_failed")`（取消导致失败则 `code="job_cancelled"`），带内部任务诊断字段与 `attemptsMade`，消息包含截断后的 `failedReason`。
  - 超时 reject `JobError(code="wait_timeout", retryable=true)`，**不会取消 job**；`timeoutMs` 必须是正整数。
  - job 不存在/已被裁剪 reject `JobError(code="job_not_found")`；`Rag.close()` 期间 pending wait 被 reject 为 `JobError(code="queue_closed")`。
  - `onProgress` 抛出的异常会清理监听并 reject `wait()`（不会取消 job）。本地同进程通过事件立即唤醒并按 JSON 去重相同进度；跨进程/重开后的进度依赖轮询间隔（内部固定 500ms）。回调不保证每个中间事件恰好一次，但会收到终态进度。
  - 参数校验严格：未知选项、非法 `timeoutMs`、非函数 `onProgress` 抛 `InvalidArgumentError`。
- `snapshot()`：`progress`/`result`/`failedReason` 的 JSON 损坏或结构非法会抛 `JobError(code="queue_error")`，不静默回退；`Rag` 关闭后调用抛 `AyakaRagError(code="closed")`。
- 后台队列/worker 级错误（例如 lease 丢失诊断、stalled 扫描失败）以单行截断（≤500 字符）写入 stderr，前缀 `[ayaka-rag queue]`；不提供公开 `onError` 回调。job 级失败经 `JobHandle.wait()` reject 与 `snapshot().failedReason` 暴露。

## 5. 内部固定队列参数（不可公开配置）

v0.1 不暴露队列调参字段；`RagConfig` 传入未知字段（包括旧的队列/外部服务/worker 配置）会抛 `ConfigError(code="invalid_config")`。内部固定默认值如下：

| 内部参数 | 固定默认值 | 语义 |
| --- | --- | --- |
| `attempts` | `3` | 最大执行次数（含首次） |
| `backoffDelayMs` | `1000` | 第 n 次失败后的延迟 = `backoffDelayMs * 2^(n-1)` |
| `lockDurationMs` | `30000` | active lease TTL；心跳按 `max(10, floor(lockDurationMs/2))` 续租 |
| `stalledIntervalMs` | `30000` | worker stalled 扫描间隔（启动时立即扫描一次） |
| `maxStalledCount` | `1` | lease 过期重排次数上限；超过后 job 进入 `failed` |
| `keepCompleted` | `1000` | 保留最新 N 条 completed 行（>=1） |
| `keepFailed` | `1000` | 保留最新 N 条 failed 行（>=1） |
| `pollIntervalMs` | `500` | worker 空闲认领与 wait 轮询间隔（本地事件会立即唤醒） |
| `cancelPollIntervalMs` | `500` | active job 取消请求轮询间隔 |

测试使用 `tests/helpers/queue-timing.ts` 调用不进包入口的内部入口覆盖时间参数，使测试毫秒级且确定性；该入口不属于公开 API。

## 6. 重试、退避、stalled 恢复与永久失败

- **可重试失败**：`EmbeddingError` / `VectorStoreError` / `ParserError` 中 `retryable=true` 的错误、非 `schema_mismatch` 的 `StorageError`、`IngestLockedError`、未知异常。失败时 `attempts+1`；若 `attempts < max_attempts` 则进入 `delayed`，`run_at = now + backoffDelayMs * 2^(attempts-1)`，lease 清空，到期后重新 claim；达到 `max_attempts` 后进入 `failed`，`failedReason` 为 `ErrorName[code]: message`（截断到 ≤500 字符）。重试会重新开始该 job 的剩余文件；已经成功提交的文档在重试时会被 `sourceHash` 跳过。字节输入的 staging 仅在 job 的 `completed` 状态成功持久化后（包括 per-file 失败/unsupported 的 partial report）统一清理；若完成持久化前 lease/owner 已丢失或 job 被重排则不清理，job 级失败与取消保留 staging 以便重试，重试成功持久化后再清理（清理异常不覆盖原错误）。同批重复 `memory:<filename>` 输入在提交前拒绝。
- **永久失败（不重试，首次失败即 failed，attempts=1）**：
  - `ConfigError`、`InvalidArgumentError`、`IndexNotReadyError`、`AyakaRagError(code="closed")`；
  - `StorageError(code="schema_mismatch")`；
  - `EmbeddingError` / `VectorStoreError` / `ParserError` 且 `retryable=false`；
  - job name 不是 `ingest`（`invalid_job_name: ...`）或 job data 不符合 v2 `{version:2, force, entries}` / 旧 v1 `{version:1, paths, force}` schema（`invalid_job_data: ...`）；
  - 主动取消（取消前缀，见 §8）。
- **单文件解析失败**：`IngestionEngine` 把单个文件的 `ParserError` 吸收到 `IngestReport.items[].failed`（`{stage, code, message, retryable}`），其余文件继续；job 整体 `completed`、`result` 是该 partial report（`failed>0`），队列不重试。
- **Stalled / lease 恢复**：
  - worker 认领 job 时设置 `lease_owner`、`lease_expires_at = now + lockDurationMs`、`started_at`；运行时心跳续租（`renewLease` 仅当行仍为 `active` 且 owner 匹配才生效）。
  - 过期条件为 `state='active' AND lease_expires_at <= now`。每次过期 `stalled_count+1`：若 `stalled_count <= maxStalledCount` 则回到 `waiting`、`run_at=now`、清空 lease，随后重新执行；若 `stalled_count > maxStalledCount` 则进入 `failed`，`failedReason = "stalled: job stalled more than allowable limit"`、`cancelled=0`、写入 `finished_at`。
  - 原 worker 若在 lease 丢失后才发现（心跳/进度写入/终态写入返回 0 行），不会覆盖新的 owner/job 状态；本地写入放弃，且不清理本次 attempt 的 staged 输入（staged 文件保留给重排后的重试），job 由 stalled 机制重排；只有终态 `completed` 成功持久化后才清理 staging。
- **`JobHandle.retry()`**：仅对 `failed` 且仍保留在表中的 job 有效（包括普通失败、取消失败、stalled 超限失败）。SQLite 会把行重置为 `waiting`、`attempts=0`、`stalled_count=0`、`cancelled=0`、`cancel_reason=NULL`、`failed_reason=NULL`、`result_json=NULL`、`progress_json=NULL`、`started_at=NULL`、`finished_at=NULL`、`run_at=now`、lease 清空；返回 `"requeued"` 并唤醒内部 worker（若该 `Rag` 仍存活）。其它状态（waiting/delayed/active/completed/unknown）返回 `"not_failed"` 且不改状态。重试后同一个 handle 可再次 `wait()`；已提交文档按 sourceHash 幂等跳过；不修改 job data（路径/force）。跨关闭/重开不能通过旧 handle 调用 `retry()`。
- **保留策略（retention）**：每次 enqueue/claim/stalled 回收/完成/失败/取消 waiting 后按 `seq` 裁剪 `ingest_jobs`：只保留最新 `keepCompleted` 条 `completed` 和最新 `keepFailed` 条 `failed` 行。裁剪只影响任务表，不删除 canonical 文档/chunks/FTS/manifest/artifacts/向量点；文档删除只能通过 `deleteDocuments()` 显式执行（详见 `docs/user/documents.md`）；被裁剪 job 的 `snapshot()` 返回 `unknown`，`retry()` 返回 `not_failed`，等待中的 `wait()` 会得到 `job_not_found`。

## 7. 取消

`handle.cancel(reason?)`：

- 不传 `reason` 时使用默认 `"cancelled by caller"`；显式传入必须是非空字符串，否则 `JobHandle` 抛 `InvalidArgumentError`。
- 返回值 `JobCancelOutcome`：
  - `"removed"`：job 处于 `waiting` / `delayed`。SQLite 把行置为 `state="failed", cancelled=1, cancel_reason=<reason>, failed_reason="AyakaJobCancelled: <reason>", finished_at=now`，worker 不会执行它；`wait()` 立即/后续 reject `JobError(code="job_cancelled")`；`snapshot()` 显示 `state:"failed", cancelled:true`（`attemptsMade` 保持 0）。该行仍保留并可 `retry()` 重放。
  - `"requested"`：job 当前 `active` 且仍由本 worker 持有。写入行内 `cancelled=1, cancel_reason=COALESCE(cancel_reason, reason)`（保留第一次取消原因）并通知本地 worker；worker 的取消轮询（立即检查 + 每 `cancelPollIntervalMs` + 本地事件）发现后通过 `AbortController` abort 正在执行的引擎。引擎在安全边界（入口/波次/文档/embed 批/upsert 批/commit 前）停止，传入 parser/embedder 的 signal 也会 abort，并清理本次已 upsert 的新向量点、不提交当前文档的 SQLite 变更；随后 job 进入 `failed`（`cancelled=1`、`failedReason="AyakaJobCancelled: <reason>"`、`attempts` 在当前值上递增 1，首轮为 1），不重试；`wait()` reject `JobError(code="job_cancelled", attemptsMade=<递增后的 attempts>)`（首轮为 1）。
  - `"already_finished"`：job 已 `completed`/`failed` 或不存在。
- 竞态：如果引擎在 worker 处理取消之前已成功提交并返回 `completed`，则完成优先：`completeJob` 写入 `completed` 并清空取消标记（`cancelled=0`），`wait()` resolve 报告，`snapshot().cancelled=false`。
- 取消是协作式轮询/事件 + `AbortSignal`；跨进程/重开后取消生效延迟上限约为 `cancelPollIntervalMs` 加上当前边界的工作时间（例如正在等待的单个 HTTP/解析调用会通过 signal 中断）。取消后需要重放时调用 `retry()`；`retry()` 会清除 `cancelled`/`cancel_reason`/`failed_reason`，job 重新变为 `waiting`。

## 8. 错误语义速查

| 错误 | code | 典型触发 | `retryable` |
| --- | --- | --- | --- |
| `JobError` | `queue_error` | SQLite 队列操作失败（`SQLITE_BUSY`/`SQLITE_LOCKED` 时 `retryable=true`）、损坏的 progress/result JSON、worker 终态写入/lock lost 包装错误 | 视情况（busy 为 true，其余通常 false） |
| `JobError` | `queue_closed` | 队列/worker 已关闭时 pending `wait()` 被拒绝或关闭中等待 | `false` |
| `JobError` | `job_failed` | `wait()` 等到非取消的失败终态 | `false` |
| `JobError` | `job_cancelled` | `wait()` 等到取消失败 | `false` |
| `JobError` | `wait_timeout` | `wait({timeoutMs})` 超时（job 继续运行） | `true` |
| `JobError` | `job_not_found` | job 行不存在/已被裁剪 | `false` |
| `RagLockedError` | `rag_locked` | `<dataDir>/.rag.lock` 被存活同进程/同主机进程/异主机/损坏内容占用 | 不重试 |
| `IngestLockedError` | `ingest_locked` | `<dataDir>/.ingest.lock` 被活跃同主机进程/其它主机/损坏内容占用 | 默认 `true`（worker 重试）；损坏锁显式 `false` |
| `IngestCancelledError` | `cancelled` | 引擎收到 aborted signal 或宿主取消；`cause` 保留 `signal.reason` | `false` |
| `ConfigError` | `invalid_config` / `missing_embedding` / `missing_secret` / `unknown_language` / `missing_resource` | 配置非法/未知字段（含已移除的队列/外部服务/worker 配置）、缺少或非法 embedding endpoint/model/secret、未知语言、包资源缺失/损坏 | 不重试 |
| `AyakaRagError` | `closed` | `Rag.close()` 后（含排空期间）调用 `submitDocuments/listDocuments/getDocument/deleteDocuments/getTable/getMedia/repairIndex/search/status` 或 `JobHandle` 方法 | 不重试 |
| `StorageError` | `sqlite_error` / `schema_mismatch` / `lock_error` / `lock_release_failed` / `artifact_error` | SQLite/迁移/锁文件/锁释放/artifact 读写清理失败；schema 高于支持版本 fail fast | 不重试（`schema_mismatch` 在队列内永久失败） |

- 配置/参数错误在 `Rag.open`、`submitDocuments`、`wait` 等入口 fail fast，不创建坏任务、不发起网络；`deleteDocuments` 参数非法同样 fail fast，写入冲突抛 `IngestLockedError`；错误类与稳定 code 通过公开包导出类型与 API 文档说明。`status().issues` 为 `{ code, message }[]`（稳定 `KBStatusIssueCode`：`manifest_missing`/`no_chunks`/`index_stale`/`projection_missing`/`vector_count_mismatch`/`vector_store_unavailable`），`CONTRACT_VERSION="4"`。

## 9. Schema v4 与回滚

- 当前 `SCHEMA_VERSION = 4`：migration v2 追加 `ingest_jobs` 表与索引 `idx_ingest_jobs_ready(state, run_at, seq)`、`idx_ingest_jobs_retention(state, seq)`；migration v3 为 `documents` 增加 `version INTEGER NOT NULL DEFAULT 1` 并创建 `idx_documents_source_path` 索引；migration v4 为 `documents` 增加 `user_metadata_json TEXT NOT NULL DEFAULT '{}'`；v1 canonical/FTS/manifest 结构与 v2 队列表保持兼容。
- 打开 v0/v1/v2/v3 数据库时在事务中按序迁移到 v4（已有 canonical/FTS/manifest/`ingest_jobs` 数据保留，旧文档 `version=1`、`userMetadata={}`）；若 `PRAGMA user_version > 4`（更新代码创建的库），`Rag.open` fail fast 抛 `StorageError(code="schema_mismatch")`，不修改 schema。
- **升级前备份**：停止所有打开该 `dataDir` 的进程，备份整个 `dataDir`（至少 `ayaka.sqlite3`、`-wal`/`-shm` 若存在，以及 `artifacts`、`cache/submissions` 与配置）。SQLite 运行中热复制可能不一致；优先停进程后复制，或使用 SQLite 备份 API/`VACUUM INTO`。不要删除 `.rag.lock`/`.ingest.lock` 来绕过占用；正常 `Rag.close()` 会释放锁。
- **回滚到只认识 schema v3 的旧版本代码**（不推荐；旧代码无法打开 v4 库，会抛 `schema_mismatch`）：
  1. 停止所有 `ayaka-rag` 进程；
  2. 优先恢复升级前备份；
  3. 或手工在 `ayaka.sqlite3` 执行（先备份；会丢失 v4 新增的 user metadata）：
     ```sql
     ALTER TABLE documents DROP COLUMN user_metadata_json;
     PRAGMA user_version = 3;
     ```
     如需继续回滚到只认识 v2 的旧代码，再执行：
     ```sql
     DROP INDEX IF EXISTS idx_documents_source_path;
     ALTER TABLE documents DROP COLUMN version;
     PRAGMA user_version = 2;
     ```
     回滚到 v1 再执行 v2 回滚（`DROP TABLE IF EXISTS ingest_jobs; DROP INDEX ...; PRAGMA user_version = 1;`）。`Rag.open` 只向前迁移，不自动降级。
- 迁移失败（例如 SQL 错误）会在事务中回滚并抛 `StorageError`，不会留下半迁移 schema。
- 旧 schema v0/v1/v2/v3 数据仍可通过当前版本升级；不要同时运行支持不同 schema 版本的进程写同一 `dataDir`。

## 10. 限制

- 仅支持单主机、单 `dataDir`、单存活 `Rag` 实例（`.rag.lock`）；多主机/跨主机共享卷与多个并发 `Rag` 实例不在范围内；同一 `dataDir` 查询可并发读（SQLite WAL）。
- 一个 job 是一个 batch（`entries` 数组），不是每文件子 job；暂无优先级/限流/定时调度/多 KB 路由；不提供 URL 输入/下载，也不提供多租户/RBAC 或嵌套 metadata 查询 DSL（只做扁平 metadata 精确 AND 过滤）。
- 内部队列参数固定，不可通过公开配置调优；不提供 worker 替换/队列 adapter/独立 worker 进程/CLI。
- 无持久 embedding 缓存（沿用 sourceHash 跳过 + MinerU parse cache + 确定性 ID/内容寻址点）；不提供全库重建命令；Qdrant 孤儿/缺失点用 `Rag.repairIndex()` 对账修复。
- 无 force 关闭：崩溃恢复依靠 lease/stalled；优雅关闭等待当前 active job 完成/落盘与在途 search/status/deleteDocuments/repairIndex 排空。进程退出前需宿主显式调用 `rag.close()`（如处理 `SIGINT`/`SIGTERM`），长检索应使用 `SearchOptions.signal`。
- 无跨重启句柄查找/重放：关闭后旧 `JobHandle` 失效；重开后的积压任务在下一次 `submitDocuments()` 触发内部 worker 时被消费；失败任务仅能在关闭前通过存活 handle 调用 `retry()`，或重开/重新提交文档（幂等跳过已提交内容）。
