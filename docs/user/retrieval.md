# 检索、过滤、取消与关闭行为

`search(query, opts?)` 返回带 citation 的结构化 `SearchResult`（`CONTRACT_VERSION="5"`）。当前 SQLite schema 为 v5（在 v4 的 `documents.user_metadata_json` 基础上增加增量维护的投影/摘要状态与索引，不改变公开检索契约）。

## 1. SearchOptions

```ts
const result = await rag.search("what is the refund policy?", {
  topK: 5,
  maxContextChars: 14_000,
  filters: {
    documentIds: ["doc-abc"],
    pages: [1, 2],
    chunkTypes: ["text"],
    metadata: { tenant: "acme", public: true },
  },
  rerank: true,
  onTrace: (event) => console.log(event.stage, event.status),
  signal: abortController.signal,
});
```

- `topK` 为正整数（1..100）；`maxContextChars` 为正整数。
- `filters` 支持 `documentIds` / `pages` / `chunkTypes` / `excludeChunkTypes` / `metadata`（严格校验，未知字段抛 `InvalidArgumentError`）。`chunkTypes` / `excludeChunkTypes` 类型为 `ChunkType[]`，仅允许 `text`、`table_row`、`table_cell`、`table_schema`、`image`，未知值抛 `InvalidArgumentError`。`metadata` 必须是**非空**扁平对象（与提交输入相同的 key/value 校验：key `^[A-Za-z0-9_.-]{1,64}$`、拒绝保留键、最多 32 keys，value string ≤1000 / finite number / boolean）；空对象 `{}`、嵌套对象/数组、非有限数字、非法 key 等均抛 `InvalidArgumentError`（在索引检查/网络/vector 调用前）。
- `rerank` 逐查询覆盖全局 rerank 配置；`onTrace` 接收阶段事件（不含 query/正文/密钥/URL）。
- `signal` 必须是 AbortSignal-like（`aborted` boolean 与 `addEventListener`/`removeEventListener` 函数），否则在索引检查与网络访问前抛 `InvalidArgumentError`。

### Filters 语义与性能

- `pages` 为任意页码与 chunk 页面区间 `[pageStart, pageEnd]` 重叠（闭区间）即匹配。
- `metadata` 按每个 key/value 精确 AND 匹配文档 `Document.userMetadata`（支持 string/finite number/boolean；类型敏感，例如 `public: true` 不匹配 `"true"` 或 `1`，`flag: 1` 不匹配 `true`）；与 `documentIds`/`pages`/`chunkTypes`/`excludeChunkTypes` 组合为 AND。
- 空数组语义为“匹配空集”：`documentIds: []`、`pages: []`、`chunkTypes: []` 会直接返回空 `hits`/`context`（保留 `onTrace` 的 `skipped` 事件与 `code: "empty_filters"`），不调用 embedding/vector search；`excludeChunkTypes: []` 是 no-op。
- `metadata` 匹配不到任何文档（或与 `documentIds` 交集为空）时同样返回空 `hits`/`context`，不调用 embedding/vector search，并保留相同的 skipped trace 语义（`embed`/`lexical`/`dense`/`fusion`/`context` 为 `skipped` 且 `code: "empty_filters"`，`rerank` 为 skipped 原因码）。
- 过滤不再在内存中物化全量 chunk ID：lexical（FTS5 OR 与 exact phrase）把条件（含 `metadata` 的 `documents.user_metadata_json` `json_extract` 子查询）下推到 SQL `WHERE`；dense 通道先由 SQLite 解析 metadata 匹配文档 ID，与 `filters.documentIds`（若有）取交集后，仅把有效 `documentIds` 与其他 filters 传给 vector store（Qdrant filter；不会把 metadata 对象传给 Qdrant）；neighbor 扩展用 canonical chunk 字段与 metadata 匹配文档 ID 集合重新校验 filters。metadata 匹配集合为空时直接早退，不调用 Qdrant。
- 空 filters 对象 `{}` 等价于不过滤。

## 2. 索引校验缓存

- 首次 `search()`（或进程内首次遇到某个 `manifest.indexVersion`）执行完整深度校验：manifest、corpus/chunk/dense-text hashes、index 兼容性（embedding model/normalize/`maxInputChars`/`queryPrefix`/`documentPrefix`、chunking/projection/vectorStore；旧 manifest 缺新字段按默认 `maxInputChars=12000` 与空前缀解释）、lexical projection、manifest counts、vector store count。`chunkingHash` 包含 segmentation 语义版本（当前 3）与 embedding surface 语义版本（当前 2），旧分块语义建立的索引会报 `IndexNotReadyError(code="index_stale")`，需重新入库。
- 同一 `manifest.indexVersion` 的后续 `search()` 只做 O(1) manifest 读取，不重复全库 hash 扫描、COUNT 或 `vectorStore.count()` 网络调用。
- 入库、同路径替换、`deleteDocuments()` 等改变索引内容哈希的变更会写入新的 `manifest.indexVersion`，下一次 `search()` 自动重新深度校验；metadata-only 更新或同内容重解析且索引哈希不变时 `indexVersion` 保持稳定（`builtAt` 更新），索引校验缓存仍然安全。校验失败不会被缓存，下一次会重试。
- `status()` 始终执行深度校验并读取 vector store count；返回精简摘要 `KBStatus`（`state`/`issues`/`dataDir`/`indexVersion`/`builtAt`/`counts`/`configuration`/`vectorStore`，不暴露内部 manifest；`configuration.embedding` 含 `model`/`dimension`/`normalize`/`maxInputChars`/`queryPrefix`/`documentPrefix`）。`status().issues` 为 `{ code, message }[]`（稳定 `KBStatusIssueCode`：`manifest_missing`/`no_chunks`/`index_stale`/`projection_missing`/`vector_count_mismatch`/`vector_store_unavailable`），`message` 为人类可读文案。索引是进程内单写者假设：如果绕过 SDK 直接篡改 SQLite 而不改变 manifest，`search()` 缓存不会察觉，需通过 `status()` 或重新 `Rag.open()` 暴露。

### `Citation.source.uri` 隐私与可移植性边界

- `Citation.source.uri` 与 `Document.sourcePath` 相同：路径/目录输入为 `path.resolve()` 后的绝对本地路径；字节输入为 `memory:<filename>`；物理 staging 路径（`<dataDir>/cache/submissions/...`）永不出现在 citation 或 `sourcePath` 中。
- `uri` 是本地来源标识，不保证是 URL 或匿名 ID。宿主若会把 citation 原样返回给外部用户，应自行脱敏/映射，或改用字节输入（`memory:<filename>`）避免暴露本机绝对路径。
- 移动 `dataDir` 不会重写已持久化的绝对路径；同路径版本更新与 `deleteDocuments({ paths })` 按该 `sourcePath` 匹配。需要变更归属时先删除旧文档再重新提交。

## 3. 取消（AbortSignal）

- `SearchOptions.signal` 透传到 query embedding HTTP 请求与 rerank HTTP 请求。
- 预取消或请求在途 abort 时：
  - embedding 阶段抛 `EmbeddingError`（`code: "aborted"`, `retryable: false`），`onTrace` 的 `embed` 阶段收到 `status: "error", code: "aborted"`；
  - rerank 阶段抛 `RerankError`（`code: "aborted"`, `retryable: false`），`onTrace` 的 `rerank` 阶段收到 error 事件。
- 已在嵌入启动前完成的本地 lexical/exact 查询可能仍会执行；dense Qdrant 请求本身不接收 signal（`VectorStore` SPI 无取消参数）；abort 不会修改或关闭索引。
- 参数校验错误（如非法 `signal` 类型、空 query）仍先抛 `InvalidArgumentError`。

## 4. 关闭与排空

- `Rag.close()` 幂等；调用后立即拒绝新的 `search()`/其他 API（`AyakaRagError(code="closed")`），包括 close 正在等待期间的新调用。
- close 先停止内部入库 worker、等待当前 active job 落盘，再等待所有在途 `search()`/`status()`/`deleteDocuments()`/`repairIndex()` 结束（各自的结果/错误仍返回给原调用方），之后才关闭 parser/vectorStore/embedder/rerank/SQLite 并释放 `.rag.lock`。
- 因此 close 不会让在途 search 因底层 DB/adapter 已关闭而报错；但长时间挂起且未传 `signal` 的 search 会延长 close。需要快速关闭时，请先 abort 传入的 `AbortController` 或等待查询完成。
- 库不提供 force 关闭或进程退出自动钩子；宿主应在 `SIGINT`/`SIGTERM` 时显式 `await rag.close()`。

## 5. 向量修复

若搜索因 Qdrant 孤儿点/缺失点报 `IndexNotReadyError(code="vector_count_mismatch")`，使用 `Rag.repairIndex()` 对账并修复向量投影；`repairIndex()` 在访问向量库前还会校验 lexical projection，FTS 投影损坏时抛 `IndexNotReadyError(code="projection_missing")`（不隐式重建 FTS，需要重新入库修复）。详见 [documents.md](documents.md)。

## 6. Embedding 前缀、Rerank model 与公开面

```ts
const rag = await Rag.open({
  dataDir: "./kb",
  embedding: {
    endpoint: "https://embedding.example.com/v1/embeddings",
    model: "bge-m3",
    queryPrefix: "query: ",
    documentPrefix: "passage: ",
    maxInputChars: 12_000,
  },
  rerank: { endpoint: "https://rerank.example.com/rerank", model: "bge-reranker-v2" },
  // ...mineru/qdrant 或注入 deps
});
```

- `embedding.queryPrefix` / `documentPrefix` 为可选字符串（默认 `""`，保留原样不 trim）。入库与 `repairIndex()` 使用 document 前缀，查询使用 query 前缀；请求 `input` 为 `prefix + 原文.slice(0, maxInputChars)`（先截断原文再拼 prefix，prefix 不计入 `maxInputChars`）。`EmbeddingClient.embed(texts)` 保留 document 语义。
- `embedding.maxInputChars` / `queryPrefix` / `documentPrefix` 会记录在索引元数据中并参与索引兼容检查；对已有索引修改任一配置后，`status()` 报 `not_ready`，`search()`/`submitDocuments()`/`repairIndex()` 显式抛 `IndexNotReadyError(code="index_stale")`，需重新入库（旧 manifest 缺字段按默认值解释）。
- `rerank.model` 可选非空字符串；配置后 `/rerank` 请求体包含 `model`，否则保持 `{ query, texts, truncate: true }`。rerank model 不参与索引兼容性检查。
- `rerank.maxCandidates` 默认 `64`（范围 1..100）；默认 lexical/dense 通道深度与 fusion 候选深度也至少为 64，且会随 `topK`/`maxCandidates` 提高。rerank 输入文本策略：含 exact identifier 的查询始终带文档 metadata（`title`/`filename`/`sectionPath`/正文）；语义查询若正文对查询 token 的 lexical coverage 低于 `0.40` 也带 metadata，否则只发送正文。metadata 文本超过 `maxTextChars` 时回退为不含 filename 的 `title` + `sectionPath` + 正文并截断；纯正文文本同样按 `maxTextChars` 截断。
- 检索 context 最多 14 个 chunks，每个查询最多 6 个 neighbor chunks；text/image neighbor 与 hits 及已选 neighbor 做规范化内容去重（仅标点/引号/空白差异视为重复）；非小表 anchor 第一轮按 rank 各取最多 1 个 neighbor，轮转后再补第 2 个（小表 table_row 首轮继续按 rank 补齐同表剩余行）。文本 anchor 的紧邻前一个同文档文本 chunk 即使属于不同 section，只要 trim 后长度 ≥ 20 且通过 filters/budget，就可作为 `neighbor_chunk` 进入 context（`table_row` 仍仅使用同表相邻行：小表 ≤16 data rows 命中时在 neighbor 预算内按 anchor rank 顺序优先补齐同表剩余行，大表保持相邻 1 行/每 anchor 最多 2 个）。
- 前 `topK` 的 `hits` 选择对同一逻辑表组（canonical caption + section + 表结构 + header labels 相同的重复版本表归并；无 caption/header labels 时按 tableId）的 `table_row` 设上限 2（按排名顺序选取，超出的行保留为溢出候选；只有当非溢出候选不足以填满 `topK` 时才按原顺序回填；返回结果始终是原候选顺序的稳定子序列）；`table_schema`/`table_cell`/text/image 及其他表不受此上限影响。
- 公开面（contract v5）：根入口只导出策展 SDK API 与公共契约类型，不再导出 `Chunk`/`Page`/`Block`/`ImageAsset`/`IndexManifest`/`IndexProjectionInfo`/`RetrievedChunk`/`IngestEvent`/`AddDocumentsOptions` 及 adapter SPI 类型；`Parser`/`VectorStore` 等 SPI 类型从子路径 `@ayaka-rag/core/adapters` 导入。`EvidenceItem.chunkType` 类型为 `ChunkType`，`EvidenceItem.scores`（含 `channels`）必填；`Citation.source` 的 `uri`/`filename`/`contentHash`/`version` 必填，`parserVersion` 可选；`SearchOptions.onTrace` 可返回 `void` 或 `Promise<void>`；公开 `Document` 不包含 `parserFingerprint`/`normalizerVersion`/`metadata`。`JobHandle` 只能由 `submitDocuments()` 返回（直接 `new JobHandle(...)` 运行时抛 `InvalidArgumentError`）；`Rag.open(config, deps?)` 只接受两个参数，运行时第三参数被忽略。
