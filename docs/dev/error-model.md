# ayaka-rag Error Model

- 更新：2026-12-25（Slice 1a 收口强化：embedding endpoint/index、storage migrations、deps 注入）
- 实现：`src/errors.ts`；adapter 边界翻译规则见各 adapter 模块。

## 1. 错误类与语义

所有错误继承 `AyakaRagError extends Error`，带稳定 `code: string` 与可选 `cause`；adapter 边界保留底层 cause，不吞错、不返回默认值 fallback。

| 错误类 | 典型 code | 触发 | 重试/处理 |
| --- | --- | --- | --- |
| `ConfigError` | `invalid_config`, `missing_embedding`, `missing_secret`, `unknown_language`, `missing_resource` | 配置字段非法/缺失（含 `embedding.endpoint` 非 http(s)/非法 URL、旧字段）、secret env 缺失、deps 注入与 `mineru`/`qdrant` 配置互斥、未知语言、包资源缺失/损坏/元数据缺失 | 不重试；`Rag.open` 立即抛，消息含字段路径与修复动作 |
| `InvalidArgumentError` | `invalid_argument` | 空/非字符串 query、非法 topK/maxContextChars/filters、非法 maxTerms 等 | 不重试；调用方修正 |
| `IndexNotReadyError` | `index_missing`, `index_stale`, `projection_missing`, `vector_count_mismatch`, `embedding_dimension_mismatch` | 搜索/入库时无 manifest/chunks、hash/模型/chunking/vectorStore/lexical 投影不一致、Qdrant count 不一致、query 维度不匹配、vector hit 指向缺失 canonical chunk | 不重试；消息含当前/期望摘要与修复动作 |
| `ParserError` | `unsupported`, `parse_failed`, `task_failed`, `timeout`, `http_error`, `invalid_output`, `aborted` | MinerUAdapter HTTP/任务/轮询/输出解析失败 | `retryable` 区分网络/超时/429/5xx（true）与 4xx/任务 failed/无效输出/取消（false）；`addDocuments` 中逐文件 failed 继续，不切换 parser |
| `EmbeddingError` | `http_error`, `timeout`, `network_error`, `invalid_response`, `dimension_mismatch`, `aborted` | embedding endpoint 失败或响应非法（含 `data[].index` 重复/越界/非整数、batch>1 缺省 index、数量/维度/非有限值异常） | client 内 `p-retry` 最多 5 次尝试（retries:4, factor:2, min 1000ms, max 8000ms）后 `retryable=true`；4xx（非 429）/非法响应/取消不重试；`addDocuments`/`search` 中止抛出 |
| `VectorStoreError` | `unavailable`, `collection_mismatch`, `operation_failed`, `cleanup_failed` | Qdrant 连接/collection 校验/upsert/search/delete/count 失败 | 网络/超时/408/429/5xx retryable=true，4xx 非 429 false；不自动删库/切换；`addDocuments` 中止抛出；替换清理失败抛 `cleanup_failed` |
| `StorageError` | `sqlite_error`, `schema_mismatch` | SQLite 打开/查询/写入/事务/JSON 列损坏；数据库 `user_version` 高于代码支持版本（`schema_mismatch`）、非法迁移列表（`schema_mismatch`）、迁移失败（事务回滚，`sqlite_error` 或原 StorageError） | 包装 cause；事务回滚；不静默继续/不自动降级 schema |
| `AyakaRagError` | `closed` | `Rag.close()` 后调用 `addDocuments/search/status` | 不重试；提示重新 `Rag.open` |

## 2. 重试与超时

- **HTTP 重试仅发生在 adapter/client 边界**：`EmbeddingClient` 与 `MinerUAdapter` 使用 `p-retry`（`retries:4`、`factor:2`、`minTimeout:1000`、`maxTimeout:8000`、`shouldRetry: err => err instanceof <Error> && err.retryable`），传递 `AbortSignal`；外部取消不重试。
- 单次 HTTP 请求超时：`AbortSignal.timeout(timeoutMs)` 与外部 signal 用 `AbortSignal.any` 合并；超时归为可重试错误，外部取消归为 `aborted` 不可重试。
- 非幂等/非法响应/4xx（除 408/429）不重试；错误消息截断远端响应体 ≤500 字符，并 redact `apiKey`/不包含 Authorization。
- 轮询 MinerU 任务受 `timeoutMs` 限制，sleep 可被 signal 中断。

## 3. 批量语义与可见性

- `addDocuments` 发现阶段：显式不支持的输入文件记 `failed`（`stage:"discover"`, `code:"unsupported_source"`）；目录内仅发现 `parser.supports` 为 true 的非隐藏文件。
- 解析阶段 `p-map` 并发 `parseConcurrency`；单个文件 `ParserError` 记 `failed`（stage/code/message/retryable）并继续；非 `ParserError` 异常中止并发并抛出。
- 基础设施错误（`EmbeddingError`/`VectorStoreError`/`StorageError`）立即中止并抛出；之前已提交文档保持可查；当前文档在 SQLite commit 前不可见（不返回半成品）。
- 纯表格/图片文档无文本 chunk：canonical 落库并在报告标 `skipped`（`reason:"no_chunks"`），不建 collection、不改变 chunkHash。
- `commitDocument` 单事务回滚：doc/pages/blocks/tables/cells/chunks/FTS/meta/manifest 要么全部生效要么全部不生效；已有 manifest 与当前 embedding/vectorStore/chunking/lexical 配置不一致时通过共享 `storage/index-compat.ts` 抛 `IndexNotReadyError(index_stale)`，不覆盖 manifest。
- `Rag.open` 失败清理：关闭本次内部创建的 adapter/DB；不关闭调用方注入的 adapter（所有权仅在成功 open 后转移）。`status()` 在空库且 vectorStore 不可用时返回 `not_ready` 并记录 `vector store unavailable` issue 与 `vectorStore.error`。
- 可见性边界是 SQLite commit；Qdrant point ID 内容寻址（含 `vectorHash = sha256(embeddingText)`）；任意 upsert 批次或 commit 失败时 engine 删除本次已成功 upsert 的新点，旧 canonical/旧向量点保持可查；成功提交后清理旧内容点，清理失败显式抛 `VectorStoreError(code="cleanup_failed")`，不掩盖已提交状态；dense hit 指向缺失 canonical 抛 `IndexNotReadyError(index_stale)`，`vectorHash` 不匹配的孤儿点被忽略。

## 4. 禁止项

- 禁止裸 `catch {}` / `.catch(() => null)` 后继续；禁止用业务错误消息字符串做分支（用 `instanceof`/`code`）。
- 传输层例外：`EmbeddingClient`/`QdrantVectorStore` 对第三方 fetch/SDK 抛出的底层错误缺少稳定 `code` 时，可把 `name`/`code`/`cause` 链作为主判据，并对底层错误消息做有限正则/状态提取作为兜底（如 `TimeoutError`、`UND_ERR_*`、`Unexpected response: 503`），不得据此吞错或改变重试以外的控制流；业务/领域错误分支只用类型/`code`。
- 禁止静默 fallback 到其他 parser/embedding/vector store 或返回空结果掩盖基础设施故障。
- 禁止日志/错误/report 中写入 API key、Authorization 或完整敏感响应体。
- 禁止在 `search` 时隐式重建索引；`IndexNotReadyError` 必须显式暴露。
