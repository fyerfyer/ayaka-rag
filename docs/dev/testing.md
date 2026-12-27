# ayaka-rag Testing

- 更新：2026-12-27（Slice 1d：统一 `src/logging.ts` 与新增 `logging.test.ts`；engine/MinerU/normalizer 模块拆分为内部子模块并更新导入；内部 export 收敛与 `noUnusedLocals`/`noUnusedParameters`；公共 API/测试断言不变）
- 验证状态：Slice 1a–1d 已实现；变更后运行 `./scripts/check.sh` 验证；本地过程日志/审查细节不随仓库提交。

## 1. 测试分层

- **unit**（`tests/unit/*.test.ts`）：纯函数/单模块；真实 Node crypto/fs 临时目录、真实 `better-sqlite3` 临时/内存库；只注入 fake 外部端口（Parser/VectorStore/Embedding HTTP）。
  - `tests/unit/logging.test.ts`：统一 logging helper：`clipText` 截断边界、`errorMessage` 原始消息、`sanitizeErrorMessage` 单行 `Name: message` 且 ≤500、`redactSecrets` 多 secret/空值脱敏、`writeDefaultLog` 单行 `[ayaka-rag <scope>] ...` 写 stderr（spy 后恢复）、`notifyErrorSafely` handler 抛错隔离（原错误 + handler 错误记录到注入 sink/默认 stderr，sink 抛错也不外泄）。
- **SQLite 队列与自动 worker（默认套件，无外部服务）**：
  - `tests/unit/queue-contracts.test.ts`：路径/自动任务 ID、`SubmitDocumentsOptions`（仅 `force`，拒绝未知选项及已移除任务 ID 选项）、`validateWaitOptions` 严格校验、job data schema、`IngestProgressTracker`、`parseJobProgress`/`parseIngestReport` guard、`executeIngestJob`（正常/非法 name/data/错误分类/取消前缀/进度回调错误）。
  - `tests/unit/queue-failfast.test.ts`：内部固定队列默认值；`RagConfig` 严格拒绝 已移除队列/外部服务/worker 配置及未知字段（`ConfigError(invalid_config)`）且不创建目录/锁；`ingest` 仅接受 `parseConcurrency`/`upsertBatchSize`；`Rag.open` 默认无网络、无 worker 公开入口（无公开 worker 启动入口且 `addDocuments` 为 `undefined`）、未知 submit 选项拒绝、关闭后调用抛 `AyakaRagError(closed)`。
  - `tests/unit/sqlite-queue-store.test.ts`：真实临时 SQLite 文件 + 两个独立 `Db` 连接；enqueue 去重（store 层 id 主键）、claim 单 active 原子性/lease/owner 校验、指数退避与 maxAttempts、永久/取消失败、`recoverStalled` 与 `claimNextJob` 内回收、waiting/active 取消、progress、`retryJob` 重置、retention 裁剪。
  - `tests/unit/sqlite-queue.test.ts`：真实 `Rag`（默认配置 + `tests/helpers/queue-timing.ts` 内部毫秒级时间覆盖）+ `FakeEmbeddingServer`（本地 HTTP 真实 fetch）+ `FakeParser`/`FlakyVectorStore`；覆盖完全自动 worker 与自动 ID（无 `queueName`）、持久化/重开与 sourceHash 跳过、重开 pending `waiting` job 保持等待且仅在下一次 `submitDocuments()` 懒启动 worker 后消费、gated parse 进度与空 no-op job、可重试失败退避后幂等跳过、永久失败/`retry()` 重放/per-file `ParserError` partial、waiting/active 取消与 retry、过期 lease stalled 恢复、并发 submit 经单 active 串行、双 Rag 同 dataDir 抛 `RagLockedError` 且 close 后可重开、优雅关闭等待 active job/落盘/retention、损坏 progress/result → `JobError(queue_error)`、关闭 pending wait `queue_closed`/幂等 close/wait_timeout、`onProgress` 抛错不中止 job。
  - `tests/unit/instance-lock.test.ts`：`<dataDir>/.rag.lock` 创建/临时文件清理/释放、存活占用抛 `RagLockedError(owner)` 且不抢占、同主机死 PID 回收、异主机/损坏内容拒绝、token 变化不误删（`lock_release_failed`）、与 `.ingest.lock` 独立共存/释放。
  - `tests/unit/write-lock.test.ts`：共享锁协议下的 `.ingest.lock` 创建/释放/临时文件清理、第二写者 `IngestLockedError(owner)`、action 抛错仍释放且优先于 release 错误、同主机死 PID 回收、异主机/损坏拒绝且不删除、token 变化不删除、`lock_release_failed`。
- **facade / adapter / engine unit**：
  - `tests/unit/rag-facade.test.ts`：配置严格校验（不在失败前创建目录/锁）、注入/互斥/所有权、`Rag.open` 无网络活动、状态/检索/预检/关闭语义、`RagLockedError` 单实例冲突与 close+reopen、构造失败释放 `.rag.lock` 且不关闭注入 adapters、关闭后 `JobHandle` 操作 `closed`。
  - `tests/unit/ingestion-engine.test.ts`：真实 SQLite + FakeParser/FakeEmbedder/FakeVectorStore；波次有界并发、后波次崩溃保留已提交波次、17 chunks `embedBatchSize=4`/`upsertBatchSize=3` 的 embed/upsert 交错时间线与进度、跨批维度不一致 `EmbeddingError`、AbortSignal 取消清理已 upsert 新点/释放锁、解析中外部 abort → `IngestCancelledError`、并发写锁 `IngestLockedError`、options/AbortSignal 校验、错误/清理/回滚/no_chunks/force/指纹语义。
  - 既有 `tests/unit/sqlite-store.test.ts` migration 测试：新库 `user_version=2` + `ingest_jobs` 幂等、v0/v1 升级 v2 保留 canonical、`user_version>2` fail fast `StorageError(schema_mismatch)`、失败迁移回滚与非法 migration 列表（schema v2 不变）。
  - 其他 unit（chunking/embeddings/lexical/fusion/context-builder/query-rules/retrieval-pipeline/identifiers/text-tokens/normalizer/mineru-adapter/qdrant-adapter/index-compat/resources/fixtures/models 等）保持既有行为断言；`normalizer.test.ts` 从 `src/ingestion/normalizer/index.ts` 导入、`mineru-adapter.test.ts` 从 `src/ingestion/parsers/mineru/index.ts` 导入，`ingestion-engine.test.ts`/`rag-facade.test.ts` 从 `src/indexing/chunking.ts` 导入 `getChunkingHash`。
- **integration（默认运行，无外部服务）**：`tests/integration/fake-e2e.test.ts` 使用真实 SQLite + 本地 HTTP fake embedding server + fake Parser/VectorStore，经 `Rag.open → submitDocuments → handle.wait → status → search → close` 跑完整入库/检索/替换/跳过/关闭流程（不调用任何显式 worker API、不 mock 项目内模块）。
- **integration（gated，不在 CI/默认套件）**：`tests/integration/*.integration.test.ts` 仅在 `AYAKA_INTEGRATION=1` 时运行：
  - `mineru.integration.test.ts`、`qdrant.integration.test.ts`、`embedding.integration.test.ts`：访问真实 MinerU/Qdrant/embedding 服务，服务不可用时按约定 skip 并记录原因，不得伪装通过；端点通过环境变量传入，不写死私有地址。
  - 无外部队列服务集成测试（外部队列/CLI/worker 路径已删除而非 skip）。
- **static/fixtures**：`tests/fixtures/` 静态样例（`mineru-structured-content.json`、`table-html.html`、`table-markdown.md`、`lexical-cases.json`、`retrieval-cases.json`、`mineru/tiny.pdf`，无 Python 依赖）；`tests/unit/generic-boundaries.test.ts`、`no-llm-deps.test.ts`、`scope-guards.test.ts`、`package-deps.test.ts` 守卫依赖/边界/范围；`scope-guards.test.ts` 还断言旧 `src/queue/logging.ts` 已删除、旧 `src/ingestion/parsers/mineru.ts`/`src/ingestion/normalizer.ts` 不存在、新模块入口存在、`src/queue/` 文件列表与公共 index 导出集合保持 Slice 1c 不变；`scripts/verify-package.mjs` 验证 tarball：无 `bin`/无 `dist/cli.js`、`dist/resources/THIRD_PARTY_NOTICES.md`、公开导出（`Rag`/`JobHandle`/`RagLockedError`/`JobError`/`IngestLockedError`/`IngestCancelledError` 等）、无公开 worker 启动方法、`addDocuments === undefined`、无已移除 queue/worker 导出、实例锁在 open 时创建/冲突抛 `RagLockedError`/close 后释放。`tsconfig.json` 开启 `noUnusedLocals`/`noUnusedParameters`，`pnpm typecheck` 防死代码回流。

## 2. 命令与 CI 门禁

- **权威门禁**：`.github/workflows/ci.yml` 在 push `main`、PR 到 `main`、手动触发时运行；`ubuntu-latest` 上 Node `22.x` / `24.x` 矩阵，执行 frozen pnpm install → typecheck → lint → test → build → verify:package。默认 CI 不运行需要本地服务的 gated integration tests。
- **CD**：`.github/workflows/release.yml` 在 `v*` tag 触发（`workflow_dispatch` 为不创建 Release 的 dry-run）：验证/构建/`pnpm pack` 上传 tarball artifact；tag 时创建 GitHub Release 并附带 `.tgz`；暂不发布 npm。
- **本地入口**：`./scripts/check.sh` 只是本地便捷快捷方式，不替代 CI；运行环境 pnpm 版本由 `package.json` 的 `packageManager` 固定；pnpm 10 构建脚本配置：`onlyBuiltDependencies: ["esbuild"]`、`ignoredBuiltDependencies: ["better-sqlite3"]`（better-sqlite3 13.2 自带预编译二进制、无需 node-gyp 编译）。

```bash
pnpm install --frozen-lockfile    # 当前 lockfile 为 pnpm-lock.yaml
pnpm typecheck
pnpm lint
pnpm test                         # 默认：unit + SQLite 自动 worker 端到端 + fake-e2e + static（无外部服务）
pnpm build
pnpm verify:package               # npm pack -> 解包 -> fake adapters 打开 Rag（SQLite schema v2/实例锁）+ 导出/打包检查
./scripts/check.sh                # 本地便捷入口：上述检查串联

# gated：真实 MinerU / Qdrant / embedding（服务可用时，端点由环境变量提供）
AYAKA_INTEGRATION=1 \
  AYAKA_MINERU_URL=https://mineru.example.com \
  AYAKA_QDRANT_URL=https://qdrant.example.com \
  AYAKA_EMBEDDING_URL=https://embedding.example.com \
  pnpm test:integration
```

当前依赖说明：运行时 **8** 个（`@qdrant/js-client-rest`、`better-sqlite3`、`cheerio`、`marked`、`p-map`、`p-retry`、`uuid`、`zod`）；开发 `typescript@7.1.2`、`vitest@5.1.2`、`vite@7.3.7`（经 `pnpm.overrides` 固定 `rollup@4.68.0`/`esbuild@0.28.2`）、`@biomejs/biome@2.5.15`、`@types/better-sqlite3`、`@types/node`。`package-deps.test.ts` 固定允许的 8 个依赖名称且断言无 `bin`；`no-llm-deps.test.ts` 只允许内部使用的 Node/外部依赖并禁止 LLM/Agent/队列外部依赖；`scope-guards.test.ts` 扫描公共导出/源文件，断言无移除模块/worker/队列抽象。

## 3. 测试可信度纪律

- 断言行为/不变量（ID/顺序/预算/citation 字段/错误类型/事务回滚/队列状态转换/时间线/锁释放/关闭持久化），不测私有实现或 mock 调用次数（外部副作用不变量如“skip 时不调用 parser/embed”除外）。
- 负路径必须存在：配置缺失/未知字段（含已移除队列/worker 配置等）/非法值、入队前 stale manifest、空 query、非法 topK/filters/选项（含移除的任务 ID 选项）、无索引、stale hash/projection、Qdrant count 不一致/不可用、Parser 4xx/5xx/超时/无效输出/cache 损坏、Embedding 4xx/429/5xx/超时/非法响应/维度不符/abort、向量清理失败、SQLite commit 回滚、SQLite busy/队列 DB 错误、损坏 job data/progress/result JSON、永久/瞬时/取消/lease 丢失/stalled、写锁与实例锁冲突/死 PID/异主机/损坏/token 不匹配、构造失败释放实例锁、关闭后调用。
- 默认套件必须实际执行断言、不得全 skip 混过；SQLite 队列端到端使用真实 `better-sqlite3` 与真实本地 HTTP fake embedding server，不 mock 项目内模块；gated integration 的 skip 原因必须在交付说明中单列。
- 临时目录/内存库/独立 collection 隔离；`afterEach`/`finally` 清理（`Rag.close` 释放 `.rag.lock`/worker/DB、关闭 server、删除临时目录）；异步测试使用 `waitUntil` 条件轮询、gate promise 与超时断言而非固定 sleep 猜状态；内部时间覆盖集中在 `tests/helpers/queue-timing.ts`（`openRagInternal` 不进包入口，公共 `RagConfig` 不接受队列字段）。
- 破坏实验（实现后抽样改坏并确认测试失败）：自动 worker 懒启动/幂等/单 active 串行/close 等待 active 与 pending wait、SQLite claim 单 active 检查/lease 过期回收/maxStalledCount、failJob retryable/attempts/backoff、cancel 标记与取消 watcher、retryJob 重置字段、公开面移除（scope/verify-package）、worker-core 取消前缀、引擎波次与 embed/upsert 交错、`.rag.lock` 冲突/死 PID/异主机/损坏/token 校验释放/构造失败清理、`.ingest.lock` 写锁、retention/固定默认值严格配置拒绝、migration v2/SCHEMA_VERSION。
- Slice 1a 既有破坏实验（RRF、Context 去重/预算、CJK 投影、citation pages、事务/manifest 回滚）保持通过。
