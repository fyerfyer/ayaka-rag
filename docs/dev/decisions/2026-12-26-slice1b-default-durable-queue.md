# ADR 2026-12-26 — Slice 1b：默认 SQLite 持久化入库队列 + 可选 BullMQ/Redis

- 状态：historical / accepted（2026-12-26；部分决策已由 `docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md` 取代）
- 关联：`docs/dev/design/slice1b-ingest-queue.md`（历史）、`docs/dev/design/sdk-design.md`、`docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md`、`docs/dev/architecture.md`、`docs/dev/error-model.md`

## 背景

Slice 1a 只有同步 `Rag.addDocuments()`：直接调用 `IngestEngine`，没有持久化任务记录、worker 进程、重试/取消/进度查询或重放。默认进程中断会丢失当前入库工作，且无法换进程/重启后恢复。用户 2026-12-26 明确要求默认具备持久化/可重放入库能力，允许对 Slice 1 做破坏性重构，并确认最终取舍：

1. 默认 SQLite 持久化队列 + 可选 BullMQ/Redis driver；
2. 从公共 API **删除 `Rag.addDocuments`**，入库只保留 `submitDocuments` + worker（`startWorker` 或 CLI）；
3. 不引入持久 embedding 缓存，不在本切片做吞吐基准/Prometheus/OTel；
4. 纳入 `JobHandle.retry()` 用于重放 failed/cancelled/stalled 超限 job。

## 决策

1. **默认 driver 为 SQLite，BullMQ 为显式可选 driver。**
   - 默认 `queue.driver="sqlite"`：在既有 `<dataDir>/ayaka.sqlite3` 中新增 `ingest_jobs` 表（`SCHEMA_VERSION=2`，migration v2，两索引）。`submitDocuments` 持久化 job；`startWorker`（in-process）或 `ayaka-rag worker --config`（独立进程）通过 `BEGIN IMMEDIATE` 原子 claim、lease + heartbeat、stalled 恢复、attempts + 指数退避、永久失败、取消、`retry()`、进度/结果/错误持久化与 retention 完成入库。无需 Redis/额外外部服务。
   - 可选 `queue.driver="bullmq"` + `redis`：使用 `bullmq`（调研 6.9.1；`package.json` 最终解析为 `^6.9.2`，lockfile 6.9.2；API/行为与 6.9.1 兼容）与 `ioredis@^6.2.0`，Queue/Worker/QueueEvents、每 KB 队列 `ingest-<kbId>`、全局并发 1、Redis 取消标记；Redis 只是队列/协调层，**不是事实源**，canonical 证据/artifacts 仍在 SQLite + 文件。
   - `Rag.open` 保持不联网；`queue.driver="bullmq"` 缺 `redis` 抛 `ConfigError(code="missing_redis")`；`redis` 仅允许在 bullmq driver 下出现；`pollIntervalMs` 仅 SQLite；SQLite `keepCompleted`/`keepFailed` 必须 ≥1，BullMQ 允许 0。
2. **在既有 `better-sqlite3` 上自建小型 `ingest_jobs` 表，而不是引入第三方 SQLite 队列库。**
   - 调研的候选（`@zukhruf/sqlite-queue` 基于实验性 `node:sqlite`、`@coderule/qulite` 功能不足、`@quatrain/queue-sqlite`/`@primitivesystemsdev/first-worker` 过新/采用不足、`better-queue` 停滞、`p-queue` 非持久、`bull` 维护停滞、Graphile Worker/pg-boss/Agenda 需 PostgreSQL/MongoDB）不满足或增加不必要依赖/风险。
   - 复用现有 `Db`/WAL/`busy_timeout=30000`/事务封装；队列行与 canonical 同库但独立表，retention 裁剪只删 `ingest_jobs`，不影响证据/FTS/manifest。核心状态机（enqueue/claim/renewLease/progress/complete/fail/cancel/retry/recoverStalled/prune）约一个模块，语义可直接测试且不引入冷门依赖。
3. **删除公共 `Rag.addDocuments`，入库仅走 `submitDocuments` + worker（`startWorker` / CLI）。**
   - 不再提供同步直通入口；提交不会隐式创建 worker。调用方显式选择：`startWorker()` 复用本进程 worker，或独立 `ayaka-rag worker --config <path>` 进程（可适用于 SQLite 或 BullMQ）。
   - 公开进度统一为 `JobProgress`；`AddDocumentsOptions` 不再从包入口导出（仅作为 `IngestionEngine.addDocuments` 内部选项保留，`IngestEvent` 作为引擎内部事件类型保留导出但不是公共入库进度回调契约）。
   - 破坏性变更（Slice 1 初步阶段，用户已确认）：旧 `addDocuments` 调用/示例/测试迁移到 `submitDocuments` + `startWorker`（或 CLI）+ `JobHandle.wait()`；`SearchResult`/`EvidenceItem`/`Citation` 字段与检索排序/ContextBuilder 语义保持不变。
4. **纳入 `JobHandle.retry()`。**
   - 仅 `failed` 行/job 可重放：SQLite 重置 `attempts/stalled_count/cancelled/failed_reason/result/progress/started_at/finished_at/lease` 等并重新入 `waiting`；BullMQ 删除取消标记后 `job.retry("failed")`。其它状态返回 `"not_failed"` 且不改状态。同一 handle 可再次 `wait()`；已提交文档按 sourceHash 幂等跳过。
5. **SQLite `keepCompleted`/`keepFailed` 强制 ≥1。**
   - SQLite 没有 BullMQ 的持久事件流可依赖；`wait()`/`snapshot()`/`retry()` 依赖保留的 job 行，`keep=0` 会导致等待错过终态/结果，因此配置层拒绝 `<1`（默认 1000）。BullMQ 仍允许 0（映射 `removeOnComplete/Fail: true`），并在文档中说明移除后无法 `snapshot`/`retry`。
6. **取消采用协作轮询，不使用实验性 BullMQ Relay。**
   - SQLite：waiting/delayed 行直接置 `failed + cancelled=1 + cancel_reason`（保留行供重试）；active 行写 `cancelled=1/cancel_reason`，本地 EventEmitter 立即唤醒取消 watcher + 跨进程每 `cancelPollIntervalMs` 轮询，触发 `AbortController`。
   - BullMQ：Redis 取消标记 key `${prefix}:${queueName}:cancel:${jobId}`（TTL 86400 秒）；waiting/delayed 写标记后 `job.remove()`，active 写标记后 worker 每 `cancelPollIntervalMs` 轮询并触发组合 `AbortSignal`；worker `finally` 删除标记，终态为 `UnrecoverableError("AyakaJobCancelled: <reason>")` 不重试；`retry()` 先删除标记。取消与完成竞态以完成为先。
   - 取消前缀 `AyakaJobCancelled: ` 与 SQLite `cancelled` 列是两 driver 统一识别 `job_cancelled` 的契约；`JobHandle.cancel(reason?)` 返回 `"removed" | "requested" | "already_finished"`。
7. **单写者由“队列层单 active + 全局并发 + 本机文件锁”共同保证。**
   - SQLite `claimNextJob` 在同一 `BEGIN IMMEDIATE` 事务内先回收过期 lease、再检查是否存在有效 active 行（存在则返回 null）、最后按 `run_at/seq` 认领最早可运行 job；保证同一 KB/同 dataDir 同时最多 1 个 active job。
   - BullMQ Worker `concurrency: 1` + 启动时 `queue.setGlobalConcurrency(1)`。
   - 引擎层 `<dataDir>/.ingest.lock`：临时文件 + `link()` 原子创建，JSON `{token,pid,hostname,owner,acquiredAt}`；同主机死 PID 残留锁可回收（token 未变才删），存活 PID/异主机/损坏锁抛 `IngestLockedError`；释放校验 token，不误删。仅支持单主机共享 dataDir；跨主机不是本切片范围。
8. **`IngestEngine` 按波次 + 单文档流式分批 + 取消清理。**
   - 发现后按 `parseConcurrency` 条目波次处理：每波 `p-map` 并发解析，再按发现顺序逐文档提交；后续波次非 `ParserError` 崩溃时前面已提交波次保留，当前波不提交。保留 per-file `ParserError` 记入报告 `failed` 的既有语义。
   - 单文档按 `embedding.batchSize`（`embedBatchSize`）分批 embed、按 `upsertBatchSize` 分批 upsert，二者交错（pending 批满即 upsert，最多驻留约一个 embed 批次的向量），不再整篇累积全部向量；新增 `progress` 的 `embed` 阶段；首批后校验维度/索引兼容并 `ensureCollection` 一次；任一批或 commit 失败时清理本次已 upsert 且不属于旧文档集合的新内容点（`(chunkId, vectorHash)`），旧 canonical/旧向量保持可查；cleanup 失败抛 `VectorStoreError(cleanup_failed)`。
   - `AbortSignal` 在入口/波次/文档/embed 批/upsert 批/commit 前检查；外部 abort 映射 `IngestCancelledError(code="cancelled", cause=signal.reason)`，外部 abort 引发的 `ParserError(aborted)` 不记 failed item。
9. **不引入持久 embedding 缓存，不做吞吐基准/指标栈。**
   - 沿用 sourceHash + parserFingerprint + normalizerVersion 跳过、MinerU parse cache、确定性 document/chunk ID、内容寻址 Qdrant 点、SQLite 单事务提交保证幂等/重试；embedding 缓存（新表/失效/维度变更/存储增长）留后续评估。
   - 有界并发/分批交错由行为测试（时间线断言）证明；吞吐/延迟/内存基准、Prometheus/OTel、FlowProducer 每文件子 job、多主机协调、CLI status/list 等留后续。
10. **错误模型与安全。**
    - 新增 `JobError`（codes：`queue_error`/`redis_unavailable`/`queue_closed`/`job_failed`/`job_cancelled`/`wait_timeout`/`job_not_found`，字段 `retryable/jobId/attemptsMade/cause`）、`IngestLockedError`（`ingest_locked`, `owner`）、`IngestCancelledError`（`cancelled`）；`ConfigError` 增加 `missing_redis`。
    - job data 只含 `{version:1, paths:绝对路径, force}`，不含密钥/文件内容/env；队列默认错误日志单行截断并脱敏 Redis URL；CLI 错误消息单行截断 ≤500；`submitDocuments` 在入队前做 manifest 兼容性预检（`IndexNotReadyError(index_stale)` 不入队），worker 侧引擎仍做同一检查（永久失败）。
    - 两 driver 共用 `worker-core.ts` 错误分类：取消/job name/data 非法/Config/InvalidArgument/IndexNotReady/closed/schema_mismatch/adapter retryable=false 为永久失败；Embedding/VectorStore/Parser retryable=true、普通 StorageError、`IngestLockedError`、未知异常可重试（SQLite 由 `failJob` 计算 attempts/backoff，BullMQ 普通 Error 交给重试，永久/取消映射 `UnrecoverableError`）。
11. **Schema v2 升级与回滚注意。**
    - `SCHEMA_VERSION=2`，migration v2 仅 `CREATE TABLE IF NOT EXISTS ingest_jobs` + 两索引：v1→v2 / v0→v2 在事务中幂等升级且保留 canonical/FTS/manifest；`user_version>2` 抛 `StorageError(schema_mismatch)` 不执行 SQL。
    - 旧代码（支持 v1）无法打开 v2 库（`schema_mismatch`）。回滚需停所有进程后恢复升级前备份，或手工 `DROP TABLE ingest_jobs` / 删除两索引并把 `PRAGMA user_version=1`（丢弃队列记录，canonical 保留）；不自动降级，文档 `docs/user/queue.md` 写明步骤与备份要求。

## 后果

- 运行时依赖从 8 个增至 10 个（新增 `bullmq@^6.9.2`、`ioredis@^6.2.0`）；提供 `bin: {"ayaka-rag": "./dist/cli.js"}`；`verify-package` 检查 CLI shebang/--help、新导出与 `Rag.addDocuments === undefined`。
- 公共 API 破坏性变化（`addDocuments` 删除、进度类型 `JobProgress`、`SCHEMA_VERSION=2`），Slice 1a 的 canonical/citation/search 契约与检索行为保持；README/用户文档/旧任务文档顶部说明已同步。
- 默认测试套件（无 Redis）即可覆盖 SQLite driver 的持久化/worker/重试/取消/retry/stalled/单写者/retention/CLI/migration v2 与引擎波次/分批/锁；BullMQ driver 由 gated 真实 Redis 集成（`AYAKA_INTEGRATION=1` + `AYAKA_REDIS_URL`，配合 `tests/fakes/redis-proxy.ts`）与 fail-fast/契约单测覆盖；验证证据保留在本地过程日志（不随仓库提交）。
- 单机/v0.1 默认零外部服务；本 ADR 中 BullMQ/Redis/CLI 相关内容已在 Slice 1c 删除（见 `docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md`）。
