# ADR 2026-12-27 — 统一内部 logging helper、模块拆分与内部 export 收敛

- 状态：accepted（2026-12-27 用户确认“直接破坏性重构”，其余按方案执行）
- 关联：`docs/dev/design/sdk-design.md`、`docs/dev/architecture.md`、`docs/dev/design/ingest-queue.md`、`docs/dev/error-model.md`、`docs/dev/testing.md`、`docs/dev/decisions/2026-12-26-slice1c-sdk-slimming.md`

## 背景

Slice 1c 收口后仍有几类维护性问题：

- 错误格式化/截断/脱敏 helper 在 `src/client.ts`、`src/ingestion/engine.ts`、`src/storage/{sqlite,migrations}.ts`、`src/queue/logging.ts`、`src/indexing/{embeddings,vectorstores/qdrant}.ts`、`src/ingestion/parsers/mineru.ts` 中重复实现，语义细节容易漂移；
- 日志只有 `src/queue/logging.ts` 一处，且与错误格式化/截断混在一起，默认 stderr 输出耦合在队列模块内；
- 三个大文件混合多个变化原因：`src/ingestion/parsers/mineru.ts`、`src/ingestion/engine.ts`、`src/ingestion/normalizer.ts`；
- 一批只在定义文件内使用的内部符号仍带 `export`，且 `tsconfig.json` 未开启未使用局部变量/参数检查，死代码容易回流。

## 决策

1. **不引入第三方 logging 框架（pino / winston / LogTape 等）**
   - ayaka-rag 定位为轻量、可嵌入的 TypeScript RAG SDK；运行时依赖固定为 8 项，新增日志依赖会扩大安装面/配置面与版本维护责任。
   - 当前日志点很少（主要是内部后台 worker 级错误），只需要单行 stderr 诊断与错误回调隔离，不需要 transport/rotation/采样/全局 sink 等能力。
   - 不新增公开 logger 配置、传输层或 `RagConfig.logger`；未来若需要结构化指标/可观测性，应作为独立设计评审，而不是现在预留抽象。

2. **统一内部 `src/logging.ts`（零新依赖，默认 stderr，内部可选 `LogSink`）**
   - `clipText(value, maxLength = 500)`：统一截断语义（保留 `...` 后缀，边界安全）。
   - `errorMessage(error)`：保留 `storage/sqlite.ts` 旧行为（`Error.message` 或 `String(error)` 的原始消息，不截断）。
   - `sanitizeErrorMessage(error, maxLength = 500)`：`Name: message`（非 Error 为 `String(error)`），折叠空白为单行并截断 ≤500。
   - `redactSecrets(text, secrets)`：忽略空/`undefined` secret，全部出现替换为 `[REDACTED]`。
   - `LogEntry { level: "warn" | "error"; scope; message; error? }`、`LogSink`、`writeDefaultLog`：写单行 `[ayaka-rag ${scope}] ${message}\n` 到 stderr（消息单行且 ≤500）。
   - `notifyErrorSafely(handler, error, log?)`：handler 必填；handler 抛错时记录原错误与 handler 错误，不向外抛；日志 sink 抛错也不破坏 worker loop/timer。
   - 删除 `src/queue/logging.ts`；queue/ingestion/storage/indexing 统一从 `src/logging.ts` 导入。`SqliteQueueBackendOptions` 接受可选内部 `logger?: LogSink`（默认 `writeDefaultLog`），错误日志 scope=`queue`，默认输出保持 `[ayaka-rag queue] ...` 单行 ≤500；该选项不进入 `src/index.ts`/`RagConfig`。
   - `indexing/vectorstores/qdrant.ts` 的对象/JSON 错误详情回退保持为局部 helper（与通用 `errorMessage` 语义不同），仅复用 `clipText`/`redactSecrets`；`parsers/mineru` 的 `errorText` 对非 Error 返回 `"unknown error"`，与 `errorMessage` 语义不同，保留在协议 helper 中。

3. **按职责拆分大文件（近逐字搬移，行为不变）**
   - `src/ingestion/engine.ts`：保留 `IngestionEngine` 编排与选项/取消校验；拆出 `discovery.ts`（发现/目录遍历/MIME 映射/去重排序）、`document.ts`（`stripFinalExtension`/`pageRange`/`buildDocument`/`buildVectorRecords`）、`embedding-vectors.ts`（`validateEmbeddingVectors`）。`getChunkingHash` 移到 `src/indexing/chunking.ts`（内部 export，不进公共 index）。
   - `src/ingestion/parsers/mineru.ts` → `src/ingestion/parsers/mineru/`：`constants.ts`、`protocol.ts`、`outputs.ts`、`cache.ts`、`adapter.ts`、`index.ts`（仅目录入口 re-export `MinerUAdapter`/`MinerUAdapterOptions`）。
   - `src/ingestion/normalizer.ts` → `src/ingestion/normalizer/`：`types.ts`、`text.ts`、`tables.ts`、`images.ts`、`normalize.ts`、`index.ts`（仅目录入口 re-export `normalizeParsed`/类型/`NORMALIZER_VERSION`）。
   - 拆分理由：发现/文档构造/向量校验、协议/输出/缓存/适配器、文本/表格/图片归一化分别对应独立变化原因；模块边界更清晰，测试与审查可局部化，同时保持既有 cache 格式、错误消息、排序/去重与归一化输出完全一致。

4. **收敛内部-only export 与编译期守卫**
   - 去掉仅在本文件使用的运行时/类型 `export`：`resolveQueueConfig`、`pruneJobs`、`IngestJobDataSchema`、`classifyJobError`、`parseManifestJson`、`INGEST_JOBS_SCHEMA_SQL` 以及 `JobProgressStage`、`SqliteJobState`、`RetentionConfig`、`CancelRequestState`、`FailTransition`、`SubmitOptions`、`LockFileContent` 等内部类型；`sanitizeErrorMessage` 随统一 logging 移至 `src/logging.ts`（仅内部/测试使用，不进公共 index）。
   - `src/index.ts` 公共导出与 Slice 1c 完全一致；不新增公开 logger/队列/内部 helper 导出。
   - `tsconfig.json` 开启 `noUnusedLocals` 与 `noUnusedParameters`，`pnpm typecheck` 作为防回流门禁。

## 否决的替代方案及理由

1. **采用 pino/winston/LogTape 等日志库**
   - 否决：为少量后台诊断日志引入额外运行时依赖、配置面与全局 sink 生命周期，违背轻量可嵌入 SDK 定位；当前只需要单行 stderr 与脱敏/截断 helper。
2. **现在增加公开 logger/onError 配置或可插拔 transport**
   - 否决：当前公开面只保留 RAG 概念；日志不是公开契约。内部保留最小 `LogSink` 注入供内部/测试即可，避免过早暴露配置。
3. **保留 `src/queue/logging.ts` 仅用于队列**
   - 否决：其他模块仍需重复截断/脱敏 helper；统一到叶子模块 `src/logging.ts` 后依赖方向简单且输出格式一致。
4. **继续把 engine/MinerU/normalizer 留在单文件**
   - 否决：单文件混合协议、缓存、解析、归一化等多个变化原因；按职责拆分且保持近逐字搬移，测试可作为行为不变的证据。
5. **仅删除未使用代码而不开启 `noUnusedLocals`/`noUnusedParameters`**
   - 否决：缺少自动门禁，死代码/未使用导入容易回流；开启后类型检查即可阻止。

## 后果与影响

- 公共 API、`SCHEMA_VERSION`、存储/cache 格式、错误码、检索/入库行为不变；运行时依赖仍为 8 项，lockfile 不变。
- 默认后台错误输出保持 `[ayaka-rag queue] <单行截断 ≤500>`；队列内部可选择注入 `LogSink`，但 `RagConfig`/公共 index 不暴露 logger。
- `src/queue/logging.ts`、`src/ingestion/parsers/mineru.ts`、`src/ingestion/normalizer.ts` 删除并由目录/模块替代；旧导入路径不再存在，内部调用方与测试已同步更新。
- 新增 `tests/unit/logging.test.ts` 锁定 logging helper 行为；`scope-guards.test.ts` 锁定旧路径消失、新模块入口存在与公共导出集合不变。
- 未来如需结构化日志/指标/外部 sink，应在明确需求与部署形态后单独立项设计。
