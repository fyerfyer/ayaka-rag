# 文档版本、删除与 Citation 回解

ayaka-rag 的 canonical evidence 以 SQLite 单一事实源保存，`Document` 带 `version`（从 1 开始）与 `userMetadata`（扁平字符串/有限数字/布尔键值），`Citation.source.version` 返回对应版本。schema 当前为 v5（v3 增加 `documents.version` + `idx_documents_source_path`，v4 增加 `documents.user_metadata_json`，v5 增加增量维护投影/摘要状态与索引），旧 v0/v1/v2/v3/v4 数据目录在 `Rag.open` 时自动事务迁移。

## 1. 输入形态、user metadata 与 staging

`Document.userMetadata` 为必填扁平对象 `Record<string, MetadataValue>`（`MetadataValue = string | number | boolean`），持久化在 schema v5 的 `documents.user_metadata_json`（v4 引入）；迁移后的旧 v3 及更早文档默认为 `{}`。`submitDocuments(inputs, opts?)` 接受：

- 字符串路径（文件或目录，解析为绝对路径）；
- 路径对象 `{ path: string; metadata?: UserMetadata }`：仅允许 `path`/`metadata` 字段，不支持覆盖 filename；目录展开时 metadata 继承到每个展开文件；
- 内存字节对象 `{ data: Uint8Array; filename: string; mimeType?: string; metadata?: UserMetadata }`：`filename` 必须是非空安全 basename（拒绝路径分隔符、`.`/`..`、控制字符），`mimeType` 缺省时按 filename 扩展名从 discovery MIME 表推断（未知扩展名保持未设置）；
- 上述输入的混合数组；空数组合法并产生 no-op job。

不提供 URL 输入/下载：宿主负责获取文档字节后通过路径或 `data` 传入，避免核心引入任意网络/SSRF 行为。

metadata 校验严格（入队前 fail fast `InvalidArgumentError`，不创建 staging/job）：必须是 plain object；key 匹配 `^[A-Za-z0-9_.-]{1,64}$`，拒绝 `__proto__`/`constructor`/`prototype`，最多 32 个 key；value 只允许 string（长度 ≤1000）/ finite number / boolean，拒绝嵌套对象/数组/null/NaN/Infinity/超长字符串。提交输入中允许空 metadata `{}`（等价无 metadata）；`SearchFilters.metadata` 中的空对象会被拒绝。

字节输入提交时原子 staging 到 `<dataDir>/cache/submissions/<uuid>/<sanitizedFilename>`；其逻辑 `Document.sourcePath` 固定为 `memory:<filename>`（`Citation.source.uri` 同样返回逻辑路径，不暴露物理 staging 路径）。同一 filename 再次提交视为同一逻辑文档的版本/元数据更新；需要区分多个内存文档时请使用不同 filename（同批重复 filename 在提交前 fail fast 拒绝，不创建 staging）。仅当 job 的 `completed` 状态成功持久化后（包括 per-file 解析失败/unsupported 的 partial report）统一清理本次 staging；若完成持久化前 lease/owner 已丢失或 job 被重排则不清理，job 级失败/取消也保留 staging 以便 `retry()`，重试成功持久化后再清理；清理失败不覆盖原处理结果/错误。

`Citation.source.uri` 与 `Document.sourcePath` 相同：路径输入为 `path.resolve()` 后的绝对路径，字节输入为 `memory:<filename>`，绝不包含物理 staging 路径。`uri` 是本地来源标识，不是保证可对外公开的 URL 或匿名 ID：若宿主会把 citation 展示给终端用户，请自行脱敏/映射为自有标识，或改用字节输入以不暴露本机绝对路径；移动 `dataDir` 不会重写既有 `sourcePath`，同路径更新与 `deleteDocuments({ paths })` 始终按该 `sourcePath` 匹配。

job data v2 为 `{ version: 2, force, entries: [{ sourceKey, readPath, filename, mimeType?, metadata, staged }] }`；仍兼容读取旧 v1 `{ version: 1, paths, force }` job（规范化为 entries，`metadata: {}`、`staged: false`）。job data 保存逻辑 source key、读取/暂存路径与 metadata，不保存文件内容；metadata 没有 secret 特殊处理，宿主不要把密钥写入 metadata。

## 2. 同路径更新与版本语义

逻辑文档身份（`sourcePath`）对路径输入为 `path.resolve()` 后的绝对路径（目录展开后的每个文件各自为绝对路径），对字节输入为 `memory:<filename>`：

- **同路径 + 同内容**（`sourceHash` 相同）：
  - 非 `force` 且 `parserFingerprint`、`normalizerVersion` 与 `userMetadata` 均匹配：跳过（`status: "skipped", reason: "already_ingested", cacheHit: true`），版本不变、不重新解析/embedding。
  - `force: true`（或 fingerprint/normalizer 变化）：原地重新解析并替换 chunks，`documentId` / 版本保持不变，旧 chunks/向量点清理。
  - 仅 `userMetadata` 变化（同路径同内容同 parser）：不跳过，重解析并原位提交同一 `documentId`，版本保持当前 `maxPathVersion` 不变，更新 `userMetadata`；旧 metadata 过滤立即不再命中。
- **同路径 + 不同内容**：生成新 `documentId`（`doc-<新 sourceHash 前 16 位>`），`version = old.version + 1`。在单个 SQLite 事务内提交新文档与投影、删除旧文档（FK cascade）并更新 manifest；成功后清理旧版本的 Qdrant 点与 `<dataDir>/artifacts/{sources,assets}/<oldDocumentId>`。失败时旧版本保持完整可查，本次已写入的新向量点回滚清理。
- **不同路径 + 相同内容**：沿用既有 `sourceHash` 去重语义——跳过并返回首次入库的文档（保留其 `sourcePath`/版本，不创建新版本；即使 `force: true` 也不会移动既有文档的 `sourcePath`，目标路径原有的其他文档也不会被删除）。同一批提交中不同路径的相同内容遵循同一规则：仅首篇入库，后续条目返回 `skipped`（处理每个条目时会按当前索引状态重新判定）。如需改变路径归属，先 `deleteDocuments()` 删除旧文档再重新提交。
- **向量写入可见性**：默认 Qdrant adapter 在入库中间批使用 `wait:false`、文档最后一批使用 `wait:true` 作为可见性 barrier，因此入库 job 完成后的下一次 `search()` 可立即命中新点。`VectorStore.upsert(records, options?: { wait?: boolean })` 的 `wait` 缺省为 `true`，自定义实现可忽略该可选参数；失败/取消会等待在途写入后清理本次新点并保留旧版本。中间批 `wait:false` 的异步写入失败若未被即时发现，后续 `status()`/`search()` 会以 `vector_count_mismatch` 等索引问题显式暴露，可用 `repairIndex()` 对账修复，不会静默返回错误证据。

> 成功提交新版本后若旧向量或 artifacts 清理失败，会显式抛错（`VectorStoreError(code="cleanup_failed")` / `StorageError(code="artifact_error")`）；新版本已提交，不会静默隐藏清理失败。向量删除与 artifact 清理相互独立尝试（抛出的第一个错误为准）；残留的孤儿向量可在 manifest 仍存在时用 `repairIndex()` 对账清理，单个 artifact 清理失败可能需要人工处理。

## 3. 查询与引用回解 API

```ts
const documents = await rag.listDocuments(); // 按 sourcePath、id 稳定排序
const doc = await rag.getDocument(documentId); // 不存在返回 null
const table = await rag.getTable(tableId); // { table, cells } 或 null
const asset = await rag.getMedia(documentId, assetName); // MediaAsset 或 null
```

- `listDocuments()/getDocument()` 返回公开 `Document` 稳定视图：`id`、`version`、`sourcePath`、`sourceHash`、`filename`、`title`、`pageCount`、`parserVersion`、`createdAt`、`userMetadata`（旧迁移文档 `{}`）；不包含内部 `parserFingerprint`/`normalizerVersion`/`metadata`。
- `getTable(tableId)` 返回完整 canonical `Table` 与按 `rowIndex, colIndex, id` 排序的 `TableCell[]`；结合 citation 的截断投影（`EvidenceItem.truncated === true`）可读取完整表格结构。
- `getMedia(documentId, assetName)` 从 `Citation.media[].assetName` 解析图片：返回 `{ documentId, name, mimeType, data: Uint8Array }`；mime 按扩展名映射（png/jpg/jpeg/webp/bmp，未知为 `application/octet-stream`）。未知 document/asset 返回 `null`；空字符串、路径分隔符、`..`、控制字符或非字符串参数抛 `InvalidArgumentError`。API 不暴露任意文件系统路径，也不允许读取 canonical asset 目录以外的文件。
- 图片解析支持 png/jpg/jpeg/webp/bmp；normalizer 识别 `data:image/bmp` / `data:image/x-ms-bmp` base64、`.bmp` 来源与 `BM` magic bytes，统一输出 `image/bmp` + `.bmp` 扩展名，未知格式（如 gif）忽略。自定义 Parser 返回同名图片资产时按出现顺序确定性重命名（首个保持名称，后续在扩展名前加 `-2`、`-3`…并避开已占用名称），block metadata、citation media `assetName` 与 `getMedia` 实测文件一致且不覆盖字节。
- `getMedia` 拒绝符号链接与目录等非普通文件（返回 `null`），并在读取前对 canonical asset 目录做 realpath 包含性校验。
- 以上生命周期/维护 API（含 `repairIndex`）在 `Rag.close()` 后调用均抛 `AyakaRagError(code="closed")`。

`EvidenceItem.truncated?: boolean`：当命中的 chunk 投影/图片 caption 绑定/context 字符预算发生截断时为 `true`（未截断时不设置该字段）。

## 4. 删除文档

```ts
const result = await rag.deleteDocuments({
  documentIds: ["doc-abc123..."],
  paths: ["docs/old.pdf"], // 传入相对/绝对路径均可，内部 path.resolve()
});
// result.deleted: Array<{ documentId, sourcePath, version }>
// result.missing: Array<{ kind: "documentId" | "path", value }>
```

约束与行为：

- `targets` 必须是对象且只包含 `documentIds` / `paths`；至少一个非空数组；数组元素必须是非空字符串；未知字段/非法类型抛 `InvalidArgumentError`。
- 不存在或重复命中的目标按项处理：找不到的 `documentId`/路径记录在 `missing`；重复命中同一文档只删除一次。字节输入文档的逻辑路径为 `memory:<filename>`，请通过 `documentIds` 删除（`paths` 会按文件系统路径 `path.resolve()` 处理）。
- 删除写入持有 `<dataDir>/.ingest.lock`（与入库串行化；锁冲突抛 `IngestLockedError(code="ingest_locked")`）。
- 顺序：解析目标 → 在单个 SQLite 事务内删除文档（FK cascade）、增量清理受影响文档的 FTS 投影并更新 manifest → 尝试删除对应 Qdrant 点，并独立尝试删除每个文档的 source/image artifacts 目录（两部分都会尝试，最后抛第一个错误）。
  - 向量删除失败显式抛 `VectorStoreError(code="cleanup_failed", retryable=false)`（此时 canonical 已删除；若仍有其他文档/索引 manifest，可调用 `repairIndex()` 对账清理孤儿点；若删除的是最后一份带 chunks 的文档导致 manifest 已移除，`repairIndex()` 会报 `index_missing`，需先重新入库任一文档生成 manifest 后再对账，或手动清理向量库）。
  - artifact 清理失败显式抛 `StorageError(code="artifact_error")`；其他文档的 artifact 仍会被尝试清理。
- 删除后若剩余 chunks 非空：沿用原 manifest 配置更新 `corpusHash`/`chunkHash`/`denseTextHash`/`counts`/`indexVersion`/`builtAt`，检索可继续使用。
- 删除最后一份带 chunks 的文档后删除 `index_manifest` 行：若同时没有其他文档，`status().state === "empty"`；若仍存在无 chunk 的文档（如纯无文本图片），`status().builtAt === null`、`status().configuration.embedding.dimension === null`、`state === "not_ready"`（`KBStatus` 不暴露内部 manifest 字段）；两种情况 `search()` 均抛 `IndexNotReadyError(code="index_missing")`。
- **v2/v3 升级旧数据**：历史版本可能在同一 `sourcePath` 下遗留多条文档（旧实现不自动删除旧版本）。`migrate` 不直接删行（避免产生未知向量孤儿点）；`deleteDocuments({ paths })` 会删除该路径下全部文档，再次 `submitDocuments` 该路径也会替换全部旧文档并递增 `version`。

## 5. 向量修复 repairIndex

崩溃、清理失败或外部操作可能让向量库留下孤儿点/缺失点，导致 `search()` 报 `IndexNotReadyError(code="vector_count_mismatch")`。公开入口：

```ts
const report = await rag.repairIndex();
// { expectedPoints, existingPoints, orphanPointsDeleted, missingPointsReembedded }
```

行为与约束：

- 先校验索引存在与一致性：manifest 缺失或 chunks 数为 0 抛 `IndexNotReadyError(code="index_missing")`；manifest hashes（corpus/chunk/denseText）或 counts 与 canonical 不一致抛 `IndexNotReadyError(code="index_stale")`，需先重新入库。`repairIndex()` 只能处理 manifest/canonical 仍存在的索引；删除最后一份带 chunks 文档后 manifest 已被移除，无法直接 repair（先重新入库生成 manifest 或手动清理向量库）。
- 持有 `<dataDir>/.ingest.lock`（与入库/删除串行化；冲突抛 `IngestLockedError(code="ingest_locked")`）。
- 在 manifest/hashes/counts/index 兼容校验之后、任何向量库读写之前校验 lexical projection（FTS5 投影/meta/hash）：损坏或不一致时 fail fast 抛 `IndexNotReadyError(code="projection_missing")`，不调用向量库 delete/upsert/listPointRefs/count，也不隐式重建 FTS；需重新入库修复 FTS 投影后再调用 `repairIndex()`。
- 需要 vector store 支持 `VectorStore.listPointRefs()`：默认 Qdrant adapter 通过分页 `scroll` 实现并严格读取 payload 的 `document_id`/`chunk_id`/`vector_hash`；自定义 vectorStore 未实现时显式抛 `VectorStoreError(code="operation_failed", retryable=false)`。
- 默认 Qdrant adapter 只写入过滤/repair 所需最小 payload（`chunk_id`/`document_id`/`vector_hash`/`chunk_type`/`pages`），仅对 `document_id`/`chunk_type`/`pages` 创建 payload 索引，`search` 仅请求 `chunk_id`/`vector_hash`，`listPointRefs` 仅请求 `document_id`/`chunk_id`/`vector_hash`；旧集合/旧点上的额外 payload 字段不影响检索与修复。
- 期望点集合来自 canonical chunks：`(documentId, chunkId, sha256(embeddingText))`。先删除实际存在但不在期望集合中的孤儿点；再按 `documentId` 分组，对缺失点用当前 embedding 配置分批重 embed（按 `embedding.batchSize`）并分批 upsert（按 `ingest.upsertBatchSize`），向量数量/维度严格对照 manifest dimension（不符抛 `EmbeddingError(code="dimension_mismatch")`）。
- 完成后校验 `vectorStore.count()` 等于 canonical chunks 数，否则抛 `VectorStoreError(code="operation_failed", retryable=false)`。
- 若删除孤儿后 embed/upsert 失败，已删除的孤儿不会恢复；修复是幂等的，修正故障后再次调用 `repairIndex()` 即可继续补齐缺失点。embed/vector store 错误保留原错误类型向上抛出。
- 修复只处理向量投影，不改动 canonical SQLite 数据/FTS/manifest，也不隐式重建索引；索引配置/模型/chunking 不兼容或 lexical projection 损坏分别先报 `IndexNotReadyError(code="index_stale")` / `IndexNotReadyError(code="projection_missing")`。

## 6. 检索上下文边界

- `search()` 返回的 `hits` 保持 top-K 排序；`context` 追加预算内 neighbor chunk/table row。
- 同 section 内文本 chunk 仍邻接同 `sectionPath` 的文本 chunk；`image` fallback 只邻接同 section 的 image chunk；非 `table_row` 的表格投影只邻接同 section、同类型且同 `tableId` 的投影；`table_row` 继续只邻接同表格相邻行（`relation.kind = "neighbor_table_row"`）。
- 文本 anchor 还可包含同文档中紧邻的前一个 canonical 文本 chunk（`chunkIndex - 1`），即使该 chunk 属于不同 section，但要求其 trim 后文本长度 ≥ 20 且通过 filters；仍记为 `relation.kind = "neighbor_chunk"`。后续跨 section chunk、短文本以及图片/表格投影不跨 section 扩展。context 预算为最多 14 个 chunks、最多 6 个 neighbor chunks。

## 7. Schema v5 与升级/回滚

- `SCHEMA_VERSION = 5`：migration v3 增加 `documents.version` 与 `idx_documents_source_path`；migration v4 增加 `documents.user_metadata_json`；migration v5 增加增量维护所需的词法投影 rowid 映射/计数、按文档摘要与投影聚合状态表，以及 `chunks(table_id,row_index)`（仅 `table_row` 的 partial index）、`tables(document_id)`、`table_cells(document_id)` 索引，并移除多余的 `idx_chunks_document_chunk_index`。v5 迁移在同一事务内重建 FTS 与 rowid 映射、回填摘要/投影状态，并更新已有 manifest 的 `corpusHash`/`chunkHash`/`denseTextHash` 与 `indexVersion`（保留原 `builtAt`/`counts`）；不需要重新 ingest、重新 embedding 或重建向量。
- 旧 v0/v1/v2/v3/v4 库在 `Rag.open` 时自动按序事务迁移到 v5（旧文档 `version=1`、`userMetadata={}`，已有 canonical/FTS/manifest/`ingest_jobs` 数据保留）；空库初始化零状态并保持 manifest 为 null。
- 打开 `user_version > 5` 的库会 fail fast 抛 `StorageError(code="schema_mismatch")`，不修改 schema、不自动降级。
- 迁移失败时整个事务回滚并抛 `StorageError(code="sqlite_error")`，数据库保持原 schema 版本与旧数据/投影/manifest，不会留下半迁移状态。
- 读取时 `documents.user_metadata_json` 损坏或不符合 metadata 校验（非对象/非法 key/value 等）会 fail fast 抛 `StorageError(code="schema_mismatch")`；旧行默认 `{}`。
- 升级前请停止所有进程并备份整个 `dataDir`（至少 `ayaka.sqlite3`、`-wal`/`-shm` 与 `artifacts/`）。v5 改变了内部 manifest 摘要语义并新增投影/状态表，旧版本代码无法打开 v5 库（会抛 `schema_mismatch`）；回滚需恢复升级前备份或重新入库，库不会自动降级。

## 8. 兼容性说明

- `CONTRACT_VERSION` 为 `"5"`；当前 SQLite schema 为 v5（存储层增量维护升级，不改变公开契约）。v5 公开契约变化：根入口不再导出 `Chunk`/`Page`/`Block`/`ImageAsset`/`IndexManifest`/`IndexProjectionInfo`/`RetrievedChunk`/`IngestEvent`/`AddDocumentsOptions` 及 adapter SPI 类型，`Parser`/`VectorStore` 等 SPI 类型迁到子路径 `@ayaka-rag/core/adapters`；公开 `Document` 移除 `parserFingerprint`/`normalizerVersion`/`metadata`（内部存储与去重语义不变）；`EvidenceItem.chunkType` 为 `ChunkType`、`EvidenceItem.scores`（含 `scores.channels`）必填；`Citation.source` 的 `uri`/`filename`/`contentHash`/`version` 必填；`SearchOptions.onTrace` 支持同步/异步回调；`KBStatus` 移除完整内部 manifest，改为 `builtAt` + 扩展 `configuration`（embedding `model`/`dimension`/`normalize`/`maxInputChars`/`queryPrefix`/`documentPrefix`）等稳定摘要，`issues` code/文案/顺序与 `state` 语义不变；`Table`/`TableCell` 保留既有 canonical 字段（含 `unit`/`scale`/`normalizedText`/`numberValue` 占位字段）。既有能力与行为保持不变：`Document.version`/`CitationSource.version`/`EvidenceItem.truncated`、`Rag.repairIndex()`/`IndexRepairReport`/`SearchOptions.signal`/可选 `VectorStore.listPointRefs()`、`Document.userMetadata`（必填，旧迁移行 `{}`）/`MetadataValue`/`UserMetadata`/`SubmitDocumentInput`/`SearchFilters.metadata`、`JobHandle` 只能由 `submitDocuments()` 返回且外部直接构造抛 `InvalidArgumentError`、`Rag.open` 运行时只接受 `(config, deps?)`；不改变 `SearchResult` 形状与检索/入库/删除/修复行为。
- 历史 v4 说明：schema v4 新增 `documents.user_metadata_json`；`KBStatus.issues` 改为 `{ code, message }[]`（稳定 `KBStatusIssueCode`：`manifest_missing`/`no_chunks`/`index_stale`/`projection_missing`/`vector_count_mismatch`/`vector_store_unavailable`）；`repairIndex()` 增加 lexical projection fail-fast 校验（`IndexNotReadyError(code="projection_missing")`）；chunking 按 `language` 显式 locale 断句并做 UTF-16 surrogate 安全切分/截断，`chunkingHash` 纳入分段语义版本（当前 3）与 embedding surface 语义版本（当前 2）；同表 `table_row` 在 topK hits 中最多 2 个（候选不足时按原候选相对顺序回填）；图片支持 BMP 与同名资产确定性重命名。
- 旧索引若 manifest 不兼容（例如语言/投影/chunking 配置或分段/embedding surface 语义变化，或 embedding 的 `maxInputChars`/`queryPrefix`/`documentPrefix` 变化），仍按既有 fail-fast 语义抛 `IndexNotReadyError(code="index_stale")`，需重新入库。旧 manifest 缺少 embedding 新字段时按默认 `maxInputChars=12000` 与空前缀解释；若旧索引实际使用非默认前缀构建，请显式传入相同配置或重新入库。
- 检索过滤下推、索引校验缓存、search 取消与 close 排空语义详见 [retrieval.md](retrieval.md)。
- 同逻辑表组 `table_row` 在 topK hits 中最多 2 个（按 canonical caption + section + 表结构 + header labels 归并跨文档重复版本表；候选不足时按原候选顺序回填），小表（≤16 数据行）命中时 context 在 neighbor 预算内按 rank 顺序优先补齐同表剩余行。
