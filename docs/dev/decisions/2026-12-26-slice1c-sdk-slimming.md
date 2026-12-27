# ADR 2026-12-26 — Slice 1c：收敛为轻量 RAG SDK（内部单一 SQLite 队列 + 自动 worker + 单实例锁）

- 状态：accepted（2026-12-26 用户确认实现）
- 关联：`docs/dev/design/sdk-design.md`、`docs/dev/design/ingest-queue.md`、`docs/dev/architecture.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`、`docs/user/queue.md`、`docs/dev/design/slice1b-ingest-queue.md`（历史）、`docs/dev/decisions/2026-12-26-slice1b-default-durable-queue.md`（历史背景）

## 背景

Slice 1b 曾把入库可靠性扩展为“默认 SQLite 持久队列 + 可选 BullMQ/Redis driver”，并引入公开 `startWorker()`/`WorkerHandle`/`StartWorkerOptions`/`ingest.worker`、公开自定义 `jobId`、队列调参配置、`QueueService`/`IngestQueueBackend` 抽象、CLI/bin 与 Redis 运维文档/示例/依赖。实际结果：

- 公开面膨胀为队列基础设施 API，用户必须理解并显式启动 worker（或运行 CLI）、driver 语义差异、jobId 去重/retention 细节与队列调参；
- BullMQ 路径在 CI 中无 Redis service，只靠 gated 集成测试；两 driver 的状态/取消/配置语义不一致（BullMQ 专有状态、取消移除 job、`keep=0` 等）；
- 两个额外运行时依赖与 CLI/Redis 运维文档/示例增加了维护面，却偏离 ayaka-rag “轻量、可嵌入、只封装 RAG 逻辑”的定位；
- 单 dataDir 允许同时打开多个 `Rag` 实例，增加并发写协调与误用风险。

用户 2026-12-26 明确：ayaka-rag 应主要封装 RAG 相关逻辑，定位为轻量、可嵌入的 TypeScript RAG SDK；不做 CLI/独立服务，不暴露 worker/队列自定义接口；用户只需配置 RAG 参数并调用 `submitDocuments()`，由库内部完全自动管理入库执行；同时增加“同一 dataDir 同时仅允许一个存活 `Rag` 实例”的约束。

## 决策

1. **SDK 定位与方案 A（内部最小 SQLite 持久任务层 + 完全自动 in-process worker）**
   - 公开 API 只保留 RAG 概念：`Rag.open/submitDocuments/search/status/close` 与 `JobHandle{id,snapshot,wait,cancel,retry}`；`submitDocuments(paths, { force? })` 返回 handle。
   - 内部复用既有 `better-sqlite3` 数据库与 `ingest_jobs` 表（`SCHEMA_VERSION=2` 不变，不新增 migration/表/依赖）：`BEGIN IMMEDIATE` 原子 claim、队列级单 active、lease/heartbeat、stalled 恢复、attempts + 指数退避、永久失败、取消、`retry()`、进度/结果/错误落盘、retention、写锁语义全部保留。
   - 队列使用固定内部默认参数（attempts 3、backoff 1000ms、lock 30000ms、stalled 30000ms、maxStalledCount 1、keepCompleted/keepFailed 1000、pollIntervalMs 500、cancelPollIntervalMs 500），不进入公开 `RagConfig`；测试通过不进包入口的内部入口（`tests/helpers/queue-timing.ts` → `openRagInternal`）覆盖时间参数。
   - 删除无第二实现的 `IngestQueueBackend` 接口与 `QueueService` 转发层；单一具体 `SqliteQueueBackend` 由 `Rag` 直接持有并管理私有 worker loop。
   - 删除公开 `jobId`：每次提交由内部 `autoJobId()` 生成 `job-<uuid>`；不接受自定义任务 ID、不提供按 ID 去重或跨重启取回句柄；极小概率 ID 碰撞按 `JobError(queue_error)` fail fast；保留 `JobError` 内部任务标识诊断字段。

2. **删除外部队列/Redis driver、CLI、公开 worker 接口与队列配置**
   - 删除 `src/queue/bullmq-backend.ts`、`src/queue/redis.ts`、`src/cli.ts`、`tests/unit/cli.test.ts`、`tests/integration/queue.integration.test.ts`、`tests/fakes/redis-proxy.ts`、`docs/user/redis-production.md`、`examples/redis/`；移除 `bullmq`/`ioredis` 依赖与 lockfile 条目；运行时依赖回到 8 项。
   - 删除 `package.json` 的 `bin`、`scripts/build-resources.mjs` 的 CLI chmod、`scripts/verify-package.mjs` 的 CLI/shebang/help 校验；不新增替代 CLI。
   - 删除公开 `Rag.startWorker`、`WorkerHandle`、`StartWorkerOptions`、`ingest.worker` 配置、worker `onError` 公开回调、`validateStartWorkerOptions`、`JobHandle.queueName`、`QueueDriver`、`QueueConfigInput`、`RedisConfigInput`、`ResolvedRedisConfig`、`JobState` 中 BullMQ 专有状态（`paused`/`prioritized`/`waiting-children`）。
   - `RagConfig` 严格拒绝 `queue`、`redis`、`ingest.worker` 等未知字段（`ConfigError(code="invalid_config")`）；`ingest` 只接受 `parseConcurrency`/`upsertBatchSize`。
   - 后台队列/worker 级错误统一写入默认 stderr 单行截断日志（≤500 字符）；job 级错误经 `JobHandle.wait()` reject 与 `snapshot().failedReason` 暴露；不提供公开错误回调。
   - 删除仅服务 BullMQ 的 `buildBullJobOptions`/`BullJobOptions`/`validateJobId`、Redis URL 脱敏专用逻辑与 `missing_redis`/`redis_unavailable` 错误码承诺。

3. **worker 启动时机：首次 `submitDocuments()` 懒启动（方案 A）**
   - `Rag.open` 保持纯打开：严格配置校验、获取实例锁、打开/迁移 SQLite、构造 adapters/内部队列对象；不联网、不启动 worker、不创建定时器。
   - 首次 `submitDocuments()` 在路径/选项校验与 manifest 兼容性预检通过后调用内部 `ensureWorkerStarted()`（幂等）；启动失败 fail fast，不写入坏 job。重复 submit 复用同一内部 worker。
   - 关闭后重开：`Rag.open` 不启动 worker，未完成 `waiting`/`delayed` 行保留；下一次 `submitDocuments()` 触发内部 worker 消费积压任务。旧 `JobHandle` 随旧 `Rag` 关闭失效，不提供跨重启按 ID 查询/重试。
   - 测试用 `tests/helpers/queue-timing.ts` 仅覆盖内部时间参数，不暴露到 `src/index.ts`。

4. **单 dataDir 单活 `Rag` 实例锁（新增约束）**
   - `Rag.open` 在 `<dataDir>/.rag.lock` 获取独占锁并持有至 `Rag.close()`；使用与 `.ingest.lock` 相同的稳健协议（共享 `src/storage/file-lock.ts`：临时文件 + `link` 原子创建、内容 `{token,pid,hostname,owner,acquiredAt}`、同主机死 PID 回收、异主机/损坏拒绝、quarantine/token 校验释放）。
   - 冲突抛新公开错误 `RagLockedError(code="rag_locked", owner?)`（导出到 `src/index.ts`），不重试/不抢占/不修改 DB/不泄漏句柄；`Rag.close()` 释放后可重新 open；构造失败清理已获取锁。
   - 原引擎写锁 `<dataDir>/.ingest.lock` 与 `IngestLockedError` 保留不变，两者独立。
   - 原“双 Rag 同 dataDir 并发”测试改写为断言 `RagLockedError`；store 层单 active 测试保留。

5. **显式生命周期与优雅关闭**
   - 维持显式 `await rag.close()`：幂等停止认领新 job、等待当前 active job 完成/失败落盘、拒绝 pending wait 为 `JobError(queue_closed)`、依次关闭 parser/vectorStore/embedder/SQLite、释放 `.rag.lock`；关闭后方法抛 `AyakaRagError(closed)`。
   - 不做进程退出自动钩子/force 关闭；宿主在 `SIGINT`/`SIGTERM` 显式 close（文档写明）。进程被强杀依赖 lease/stalled 恢复。

6. **文档与守卫收敛**
   - 重写 `README.md`、`docs/user/queue.md`（全自动入库 + `JobHandle` + 内部持久化 + `RagLockedError`/显式 close/懒启动/重开恢复；无 worker API/配置、CLI、自定义任务 ID、外部队列/Redis 配置承诺）。
   - 更新 `docs/dev/architecture.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`；新增总体设计 `docs/dev/design/sdk-design.md` 与当前模块设计 `docs/dev/design/ingest-queue.md`；在 `docs/dev/design/slice1b-ingest-queue.md` 顶部标注 BullMQ/Redis/CLI/jobId/startWorker 等为历史（superseded）。
   - 更新静态/打包守卫：`package-deps` 精确 8 依赖且无 `bin`；`no-llm-deps` 移除已删依赖允许项；`scope-guards` 删除 BullMQ import 守卫，改为断言公开面/无 worker/队列配置/已删模块/无自定义队列接口/`RagLockedError` 导出；`verify-package.mjs` 删除 CLI 检查并验证导出、无 `dist/cli.js` 与 `.rag.lock` 生命周期。
   - 删除/重写测试中引用旧队列配置/CLI/worker/自定义任务 ID/外部队列/双 Rag 共享 dataDir 的用例；新增自动 worker、懒启动重开、单实例锁（`.rag.lock` 冲突/恢复/异主机/损坏/token/构造失败/与 `.ingest.lock` 独立）等行为测试；默认测试无外部服务依赖。

## 否决的替代方案及理由

1. **方案 B：保留 BullMQ 作为高级可选 driver（+ CI Redis service / docker-compose.test / 可选 CLI）**
   - 否决：与轻量单机嵌入 SDK 定位不符；保留会继续泄漏 driver 语义（专有状态/取消差异/队列配置/运维文档），增加 2 个依赖与大量 BullMQ/Redis 专属代码；当前 CI 无 Redis 覆盖，补齐需要长期维护外部 Redis service；用户明确选择方案 A 并删除全部 worker 公开接口。

2. **方案 C：独立服务/Docker/HTTP API/CLI 产品化**
   - 否决：需要 HTTP API/鉴权/多租户/部署/监控/运维契约，远超轻量可嵌入 SDK 目标；当前核心价值是检索/证据/citation 与可靠入库行为，不是服务运维平台。

3. **保留公开 `jobId` 作为幂等/重放键**
   - 否决：既有去重语义依赖 BullMQ 与 retention 细节（移除后失效），与“返回旧 handle”耦合，且 RAG 层已有 sourceHash + parse cache + 确定性 ID/内容寻址点的文档幂等；未来如有需要应重新设计显式幂等键/查询 API，而不是暴露原始任务 ID。

4. **保留公开队列调参（attempts/backoff/lease/retention/poll 等）**
   - 否决：与“队列/worker 是内部实现”定位冲突；v0.1 内部固定默认值足够，测试通过内部时间覆盖保持毫秒级确定；未来有真实调优需求再经设计评审引入显式高级配置。

5. **保留 `startWorker`/manual 模式/自定义 worker/队列 adapter 接口**
   - 否决：用户明确只需配置 RAG 参数并调用 `submitDocuments`；库在单进程内自动管理 worker 生命周期，减少认知负担与误用；当前只有 SQLite 一个真实实现，保留接口/包装层属于无第二实现的抽象；将来若有多进程/外部服务化需求，属于新部署形态与新设计，不应现在预留。

6. **保留 `Rag.addDocuments` 同步路径**
   - 已由 Slice 1b 删除；本次不回退。持久/可恢复入库语义由内部自动队列承担，用户入口统一为 `submitDocuments` + `JobHandle`。

## 后果与影响

- **运行时依赖**从 10 项降为 8 项（移除 BullMQ/ioredis）；`package.json` 无 `bin`；`src/cli.ts`/`dist/cli.js` 不存在；lockfile 同步移除外部包条目。
- **破坏性变更（预发布阶段，用户已确认）**：删除公开 `Rag.startWorker`/`WorkerHandle`/`StartWorkerOptions`/`ingest.worker`、公开 `jobId`、队列/Redis 配置字段、`QueueDriver`/`QueueConfigInput`/`RedisConfigInput`、`JobHandle.queueName`、BullMQ 专有 `JobState` 值、CLI/bin、外部队列依赖/文档/示例；调用已移除字段/选项 fail fast（`ConfigError(invalid_config)` / `InvalidArgumentError` / TypeScript 类型不存在），不静默 fallback。
- **保留契约**：`SearchResult`/`EvidenceItem`/`Citation`、检索排序/ContextBuilder/RRF/FTS5 语义、`IngestEngine` 波次/分批/取消/写锁语义、`SCHEMA_VERSION=2` 与 `ingest_jobs` 表结构、既有 SQLite 重试/退避/永久失败/partial failure/取消/`retry()`/stalled/lease/retention/写锁语义、既有错误类层次（`JobError` 等）与 `JobHandle` 核心方法。
- **新行为**：单 dataDir 单活 Rag 实例（`RagLockedError`）与首次 `submitDocuments()` 懒启动内部 worker；`Rag.close()` 幂等释放锁/等待 active job 落盘/关闭资源；后台 worker 错误走默认 stderr 日志，无公开回调。
- **测试/验证**：默认 `pnpm test`（无外部服务）覆盖自动 worker/懒启动重开/单实例锁/配置拒绝/取消/重试/stalled/保留/schema v2/打包守卫；无 Redis gated 测试/全 skip 伪装；最终门禁与破坏实验证据记录在本地任务日志（不提交）。
- **回滚**：实现集中于未提交改动，可按文件回退；schema 无变化，无需数据迁移/回滚；若旧进程被强杀，残留 `.rag.lock`/`.ingest.lock` 在同主机死 PID 情况下可自动回收，异主机/损坏锁需人工确认后清理（不自动抢占）。
