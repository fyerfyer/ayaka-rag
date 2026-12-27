# ayaka-rag Error Model

- 更新：2026-12-26（Slice 1c：轻量 RAG SDK；单一内部 SQLite 队列 + 自动 worker；单 dataDir 实例锁；移除外部队列/CLI/公开 worker 错误面/自定义任务 ID）
- 实现：`src/errors.ts`；统一错误文本截断/脱敏与默认 stderr 日志见 `src/logging.ts`；adapter 边界翻译规则见各 adapter 模块；队列分类见 `src/queue/worker-core.ts` 与 `docs/dev/design/ingest-queue.md`。

## 1. 错误类与语义

所有错误继承 `AyakaRagError extends Error`，带稳定 `code: string` 与可选 `cause`；adapter/队列边界保留底层 cause，不吞错、不返回默认值 fallback。

| 错误类 | 典型 code | 触发 | 重试/处理 |
| --- | --- | --- | --- |
| `ConfigError` | `invalid_config`, `missing_embedding`, `missing_secret`, `unknown_language`, `missing_resource` | 配置字段非法/缺失、未知配置字段（含队列/外部服务/worker 字段）、`embedding.endpoint` 非 http(s)/非法 URL、secret env 缺失、deps 注入与 `mineru`/`qdrant` 配置互斥、未知语言、包资源缺失/损坏 | 不重试；`Rag.open` 立即抛，消息含字段路径与修复动作，不创建目录/锁/DB、不联网 |
| `InvalidArgumentError` | `invalid_argument` | 空/非字符串 query、非法 topK/maxContextChars/filters、非法输入路径、未知 submit/wait 选项（包括已移除的自定义任务 ID 选项）、非法 cancel reason、非法引擎内部选项等 | 不重试；调用方修正；`submitDocuments` 校验失败不入队、不启动 worker |
| `IndexNotReadyError` | `index_missing`, `index_stale`, `projection_missing`, `vector_count_mismatch`, `embedding_dimension_mismatch` | 搜索/入库时无 manifest/chunks、hash/模型/chunking/vectorStore/lexical 投影不一致、Qdrant count 不一致、query 维度不匹配、vector hit 指向缺失 canonical chunk、`submitDocuments` 入队前 manifest 与当前配置不兼容 | 不重试；消息含当前/期望摘要与修复动作；`submitDocuments` 预检失败不入队；worker 侧引擎检查失败为永久失败 |
| `ParserError` | `unsupported`, `parse_failed`, `task_failed`, `timeout`, `http_error`, `invalid_output`, `aborted` | MinerUAdapter HTTP/任务/轮询/输出解析失败 | `retryable` 区分网络/超时/429/5xx（true）与 4xx/任务 failed/无效输出/取消（false）；引擎中逐文件 `ParserError` 记入 `IngestReport.items[].failed` 并继续（不重试 job）；外部 abort 导致的 `aborted` 映射为 `IngestCancelledError` 而非 failed item |
| `EmbeddingError` | `http_error`, `timeout`, `network_error`, `invalid_response`, `dimension_mismatch`, `aborted` | embedding endpoint 失败或响应非法（含 `data[].index` 重复/越界/非整数、batch>1 缺省 index、数量/维度/非有限值异常） | client 内 `p-retry` 最多 5 次尝试（retries:4, factor:2, min 1000ms, max 8000ms）后 `retryable=true`；4xx（非 429）/非法响应/取消不重试；`search` 直接抛出；worker 中按 `retryable` 交给内部队列重试或永久失败 |
| `VectorStoreError` | `unavailable`, `collection_mismatch`, `operation_failed`, `cleanup_failed` | Qdrant 连接/collection 校验/upsert/search/delete/count 失败 | 网络/超时/408/429/5xx retryable=true，4xx 非 429 false；不自动删库/切换；`cleanup_failed`（retryable=false，cause 保留原错误）用于替换/取消/失败清理失败；worker 中按 `retryable` 分类 |
| `StorageError` | `sqlite_error`, `schema_mismatch`, `lock_error`, `lock_release_failed` | SQLite 打开/查询/写入/事务/JSON 列损坏；数据库 `user_version` 高于代码支持版本或非法迁移列表（`schema_mismatch`）；迁移失败（事务回滚，`sqlite_error` 或原 StorageError）；锁文件写入/读取/删除/释放失败 | 包装 cause；事务回滚；不静默继续/不自动降级 schema；worker 中 `schema_mismatch` 永久失败，其它 `StorageError` 可重试 |
| `JobError` | `queue_error`, `queue_closed`, `job_failed`, `job_cancelled`, `wait_timeout`, `job_not_found` | 见 §1.1 | 字段 `retryable: boolean`、内部任务标识诊断字段、`attemptsMade?: number`；见下 |
| `RagLockedError` | `rag_locked` | `<dataDir>/.rag.lock` 被存活同进程/同主机进程/异主机或损坏锁内容占用；`owner?: {pid,hostname,owner,acquiredAt}` | 不重试、不抢占；`Rag.open` fail fast；同主机死 PID 残留锁可回收；`close()` 释放后可重开 |
| `IngestLockedError` | `ingest_locked` | `<dataDir>/.ingest.lock` 被活跃同主机 PID/异主机/损坏内容占用；`owner?: {pid,hostname,owner,acquiredAt}` | 默认 `retryable=true`（worker 按可重试错误退避）；损坏锁显式 `retryable=false`；不抢占；异主机需人工处理 |
| `IngestCancelledError` | `cancelled` | 引擎收到 aborted signal 或取消；`cause` 保留 `signal.reason`/取消原因 | `retryable=false`；不记录为 per-file failed |
| `AyakaRagError` | `closed` | `Rag.close()` 后调用 `submitDocuments/search/status` 或 `JobHandle` 方法 | 不重试；提示重新 `Rag.open` |

### 1.1 `JobError` codes

| code | 触发 | `retryable` |
| --- | --- | --- |
| `queue_error` | SQLite 队列操作失败（`SQLITE_BUSY`/`SQLITE_BUSY_SNAPSHOT`/`SQLITE_LOCKED`/`database is locked`/`database table is locked` 映射为 `retryable=true`，其它为 false）；损坏的 `progress_json`/`result_json` 或非法 payload；自动任务 ID 碰撞；worker 关闭/心跳/取消/终态写入的包装错误 | busy 为 `true`；其余通常 `false` |
| `queue_closed` | 队列/worker 已关闭：pending `wait()` 被关闭 reject、关闭后仍尝试队列操作 | `false` |
| `job_failed` | `JobHandle.wait()` 等到非取消的失败终态（`failedReason` 非取消前缀），带内部任务标识与 `attemptsMade` | `false` |
| `job_cancelled` | `wait()` 等到取消失败（`failedReason` 以 `AyakaJobCancelled: ` 开头或 SQLite `cancelled=1`），带内部任务标识与可选 `attemptsMade` | `false` |
| `wait_timeout` | `wait({timeoutMs})` 超时；**不取消 job**，带内部任务标识 | `true` |
| `job_not_found` | SQLite job 行不存在/已被 retention 裁剪 | `false` |

说明：SQLite worker 读到损坏的 `data_json` 时先走默认 stderr 日志通知 `JobError(queue_error)`，随后以 `rawData=null` 交给 `executeIngestJob`，job 终态失败原因为 `invalid_job_data: ...`（`wait` 返回 `JobError(code="job_failed")`，`retryable=false`）；即 `queue_error` 是通知/解析错误，终态契约仍是不可重试的 job 失败。后台 worker 级错误统一走默认 stderr 日志（单行截断 ≤500），不提供公开错误回调。

## 2. 队列错误分类与重试/退避（`worker-core.ts`）

| 捕获情形 | 归一化结果 | 是否重试 |
| --- | --- | --- |
| 组合 signal 已 abort（取消/lease 丢失）或 `IngestCancelledError` | `failedReason = "AyakaJobCancelled: " + reason`（`cancelled:true`）；`reason` 取 `IngestCancelledError.cause`/`signal.reason`/默认 `"cancelled by caller"`；终态进度 `stage:"cancelled"` | 否 |
| job name 非 `"ingest"` / job data 不满足 `{version:1, paths:string[], force:boolean}` strict schema | 永久失败字符串 `invalid_job_name: expected ingest, received ...` / `invalid_job_data: ...`（不调用引擎） | 否 |
| `ConfigError` / `InvalidArgumentError` / `IndexNotReadyError` / `AyakaRagError(code="closed")` | `failedReason = formatJobError(error)` | 否 |
| `StorageError(code="schema_mismatch")` | 同上 | 否 |
| `EmbeddingError` / `VectorStoreError` / `ParserError` 且 `retryable===false` | 同上 | 否 |
| `EmbeddingError` / `VectorStoreError` / `ParserError` 且 `retryable===true`、其它 `StorageError`、`IngestLockedError`、未知 `Error`/非 Error | 同上（可重试失败） | 是（有界 attempts + 指数退避） |

- `formatJobError(error)`：`${error.name}[${code ?? "error"}]: ${message}`；非 Error 为 `Error[error]: <string>`；截断至 **500** 字符；不包含堆栈/密钥。
- **SQLite 队列**：`failJob` 在 `BEGIN IMMEDIATE` 事务内令 `attempts = row.attempts + 1`；`cancelled || !retryable || attempts >= max_attempts` → `failed`（写 `failed_reason`、`cancelled`、`cancel_reason`、`finished_at`）；否则 `delayed` 且 `run_at = now + backoff_delay_ms * 2^(attempts-1)`（内部固定默认 `backoffDelayMs` 1000、`attempts` 3，不可公开配置）；达到 `max_attempts` 后永久 failed。永久失败首次即 failed，`attemptsMade===1`。
- **单文件 partial failure**：引擎吸收 `ParserError` 到 `IngestReport.items[].failed`，job 整体 `completed`，结果写入 `result_json`，不重试。
- **进度错误**：进度写入失败（SQLite `updateJobProgress` 0 行视为 lease 丢失并 abort；抛错走默认 stderr 日志）不终止 job；`JobHandle.wait({onProgress})` 回调抛错则清理监听并 reject 原错误（不取消 job）。
- **取消前缀**：`AyakaJobCancelled: `（`src/queue/constants.ts`）；`JobHandle.wait`/`snapshot`、SQLite `cancelled` 列统一用于判定 `cancelled`/`job_cancelled`。取消终态不重试；SQLite `cancel()` waiting 直接置 failed+cancelled（`attempts` 不增）而 active 失败时 `attempts+1`（`attemptsMade=1`）。
- **Lease/lock 丢失**：SQLite 心跳/进度/终态写入返回 0 行时放弃当前本地尝试并写默认 stderr 日志 `JobError("... lease lost ...", {code:"queue_error"})`，不覆盖新 owner，job 由 stalled 扫描回收（`stalled_count+1`，超过 `maxStalledCount` → failed，`failedReason = "stalled: job stalled more than allowable limit"`）。
- **写锁**：`IngestLockedError` 在 worker 中 `retryable=true`（退避后重试）；直接引擎调用立即抛出，`owner` 提供 pid/hostname/owner/acquiredAt；损坏锁 `retryable=false`。
- **实例锁**：`Rag.open` 获取 `.rag.lock` 失败即 `RagLockedError(rag_locked)`（不重试/不抢占）；与 `.ingest.lock` 相互独立。

## 3. HTTP/外部 adapter 重试与超时

- **HTTP 重试仅发生在 adapter/client 边界**：`EmbeddingClient` 与 `MinerUAdapter` 使用 `p-retry`（`retries:4`、`factor:2`、`minTimeout:1000`、`maxTimeout:8000`、`shouldRetry: err => err instanceof <Error> && err.retryable`），传递 `AbortSignal`；外部取消不重试。
- 单次 HTTP 请求超时：`AbortSignal.timeout(timeoutMs)` 与外部 signal 用 `AbortSignal.any` 合并；超时归为可重试错误，外部取消归为 `aborted` 不可重试；队列层 `wait({timeoutMs})` 超时只影响等待调用（`wait_timeout`），不取消后台 job。
- 非幂等/非法响应/4xx（除 408/429）不重试；错误消息截断远端响应体 ≤500 字符，并 redact `apiKey`/不包含 Authorization。
- 轮询 MinerU 任务受 `timeoutMs` 限制，sleep 可被 signal 中断。

## 4. 批量语义与可见性

- `Rag.submitDocuments`：路径/选项校验 + 索引兼容性预检（已有 manifest 不兼容 → `IndexNotReadyError(index_stale)` 且不入队）；空数组是合法 no-op job；自动生成内部 `job-<uuid>` ID，不接受自定义任务 ID/按 ID 去重；未知选项（含已移除的任务 ID 选项）抛 `InvalidArgumentError` 且不入队、不启动 worker；内部 worker 启动失败时 fail fast，不创建坏 job。`Rag.open` 配置非法不建目录/锁/DB、不联网；锁冲突抛 `RagLockedError` 不修改 DB。
- `Rag.close()`：幂等；pending `wait()` reject `JobError(queue_closed)`；等待当前 active job 完成/失败落盘后关闭队列/adapters/DB 并释放 `.rag.lock`；关闭后 `Rag`/`JobHandle` 除 `close()` 外的方法抛 `AyakaRagError(closed)`。
- `JobHandle.wait` 错误：完成 resolve 报告；失败 `JobError(job_failed)`；取消 `JobError(job_cancelled)`；超时 `JobError(wait_timeout, retryable=true)`；不存在/被裁剪 `JobError(job_not_found)`；关闭 `JobError(queue_closed)`。`onProgress` 抛错原样 reject 并清理监听。`snapshot` 损坏 payload → `JobError(queue_error)`。
- `Rag.open` 失败清理：关闭本次内部创建的 adapter/DB、释放已获取的 `.rag.lock`；不关闭调用方注入的 adapter（所有权仅在成功 open 后转移）。`status()` 在空库且 vectorStore 不可用时返回 `not_ready` 并记录 `vector store unavailable` issue 与 `vectorStore.error`。
- 可见性边界是 SQLite commit；Qdrant point ID 内容寻址（含 `vectorHash = sha256(embeddingText)`）；任意 embed/upsert 批次、进度回调或 commit 失败时 engine 删除本次已成功 upsert 的新点（不在旧 canonical 集合中，按 `(chunkId,vectorHash)` 去重），旧 canonical/旧向量点保持可查；清理失败显式抛 `VectorStoreError(code="cleanup_failed", retryable=false, cause=原错误)`，不掩盖原错误。成功后清理旧内容点，清理失败同样抛 `cleanup_failed`，不掩盖已提交状态；dense hit 指向缺失 canonical 抛 `IndexNotReadyError(index_stale)`，`vectorHash` 不匹配的孤儿点被忽略。
- 引擎波次：后续波次非 `ParserError` 崩溃时之前已提交波次/文档保持可查，当前波未提交文档不提交；per-file `ParserError` 继续；纯表格/图片文档无文本 chunk → canonical 落库并在报告标 `skipped`（`reason:"no_chunks"`）；外部 abort / `IngestCancelledError` 不记 failed item，清理本次新点并抛 `IngestCancelledError(code="cancelled", cause=signal.reason)`。
- **Breaking（Slice 1b/1c）**：公开 `Rag.addDocuments` 已移除，`AddDocumentsOptions` 不再从包入口导出；入库错误通过 `submitDocuments` 预检（`InvalidArgumentError`/`IndexNotReadyError`/`RagLockedError`/`ConfigError`）与 `JobHandle.wait`（`JobError`）暴露；引擎内部 `IngestEngine.addDocuments` 仍可抛原始 `ParserError`/`EmbeddingError`/`VectorStoreError`/`StorageError`/`IngestCancelledError`/`IngestLockedError`（供 worker 分类与引擎单测）。

## 5. 禁止项

- 禁止裸 `catch {}` / `.catch(() => null)` 后继续；禁止用业务错误消息字符串做分支（用 `instanceof`/`code`）。
- 传输层例外：`EmbeddingClient`/`QdrantVectorStore` 对第三方 fetch/SDK 抛出的底层错误缺少稳定 `code` 时，可把 `name`/`code`/`cause` 链作为主判据，并对底层错误消息做有限正则/状态提取作为兜底（如 `TimeoutError`、`UND_ERR_*`、`Unexpected response: 503`），不得据此吞错或改变重试以外的控制流；业务/领域错误分支只用类型/`code`。
- 禁止静默 fallback 到其他 parser/embedding/vector store/队列实现或返回空结果掩盖基础设施故障；禁止自定义/可替换队列 adapter 的静默回退。
- 禁止日志/错误/report/job data 中写入 API key、Authorization 或完整敏感响应体；后台队列日志单行截断 ≤500 字符；禁止静默吞掉 lease 丢失/写锁冲突/取消错误。
- 禁止在 `search` 时隐式重建索引；`IndexNotReadyError` 必须显式暴露；禁止自动降级 schema 版本。
