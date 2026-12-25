# ADR 2026-12-24 — Evidence / Citation 契约 v1

- 状态：accepted
- 关联：`docs/dev/design/slice1a-minimal-rag.md` §2

## 决策

- 公开 TypeScript 类型使用 camelCase；SQLite 列/Qdrant payload 内部使用 snake_case，在 storage/adapter 边界映射。
- `SearchResult { contractVersion: "1", query, indexVersion, hits: EvidenceItem[], context: EvidenceItem[] }`；`hits` 为融合后 topK，`context` 为预算准入子集且保留 hits 中 1-based `rank`。
- `EvidenceItem { citation, content, chunkType, rank, scores?: { fused?, channels? } }`。
- `Citation { id, documentId, chunkId, title, source{ uri?, filename?, contentHash?, parserVersion? }, locator{ pages, sectionPath, blockIds, tableId?, rowIndex?, cellIds? } }`；`id = chunkId`；`source.uri = Document.sourcePath`；`source.contentHash = Document.sourceHash`；`pages` 为 1-based 页码数组。
- 不包含答案/生成/prompt/marker 字段；不解析或校验模型输出中的引用标记；宿主决定引用展示格式。
- 不提供 `asTool()`；宿主直接使用结构化 `SearchResult` 或自行包装。

## 后果

- 契约字段稳定，可被宿主映射为 `[S1]`/脚注/链接等展示；破坏性变更需升 `contractVersion`。
- 证据必须来自 SQLite canonical 记录，缺失 canonical chunk/document 或 dense hit 指向缺失 canonical 时 pipeline 抛 `IndexNotReadyError(index_stale)` 而非编造 citation；`vectorHash` 不匹配的孤儿向量点不算证据（被忽略）。
