import { EMBEDDING_DEFAULTS } from "../../config/defaults.js";
import { utcNow } from "../../domain/ids.js";
import type { IndexManifest } from "../../domain/manifest.js";
import { StorageError } from "../../errors.js";
import {
  readDocumentDigestContributions,
  readProjectionDigestState,
  writeDocumentDigestContribution,
  writeProjectionDigestState,
} from "../digest-state.js";
import {
  addDigestContribution,
  computeDocumentDigestContribution,
  finalizeChunkHash,
  finalizeCorpusHash,
  finalizeDenseTextHash,
} from "../digests.js";
import {
  assertIndexCompatibleFor,
  buildIndexCompatibilityExpectationFromFields,
} from "../index-compat.js";
import {
  LEXICAL_BACKEND,
  LEXICAL_BM25_B,
  LEXICAL_BM25_K1,
  LEXICAL_TOKENIZER,
  prepareDocumentLexicalRows,
  replaceDocumentLexicalRows,
} from "../lexical-projection.js";
import { computeIndexVersion, writeManifest } from "../manifest.js";
import { prepareCached, withTransaction } from "../sqlite.js";
import { getChunkRefsForDocuments, replaceChunksRaw } from "./chunks.js";
import { replaceBlocksRaw, replacePagesRaw, upsertDocumentRaw } from "./documents.js";
import { getManifest } from "./stats.js";
import { replaceTablesRaw } from "./tables.js";
import type {
  CommitDocumentInput,
  CommitDocumentResult,
  EvidenceStoreContext,
  OldChunkRef,
  ReplacedOldChunkRef,
} from "./types.js";

export function commitDocument(
  context: EvidenceStoreContext,
  input: CommitDocumentInput & { replaceDocumentIds?: string[] },
): CommitDocumentResult {
  const { db } = context;
  return withTransaction(db, () => {
    const documentId = input.document.id;
    const embedding: IndexManifest["embedding"] = {
      model: input.embedding.model,
      normalize: input.embedding.normalize,
      dimension: input.embedding.dimension,
      maxInputChars: input.embedding.maxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
      queryPrefix: input.embedding.queryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
      documentPrefix: input.embedding.documentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
    };
    const existingManifest = context.wrap(() => getManifest(db));
    if (existingManifest !== null) {
      assertIndexCompatibleFor(
        existingManifest,
        buildIndexCompatibilityExpectationFromFields({
          embedding: {
            model: embedding.model,
            normalize: embedding.normalize,
            maxInputChars: embedding.maxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
            queryPrefix: embedding.queryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
            documentPrefix: embedding.documentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
          },
          embeddingDimension: existingManifest.counts.chunks > 0 ? embedding.dimension : undefined,
          chunkingHash: input.chunkingHash,
          projectionVersion: input.projections.version,
          projections: input.projections,
          vectorStore: input.vectorStore,
        }),
      );
    }

    const existingDocument = prepareCached(db, "SELECT id FROM documents WHERE id = ?").get(
      documentId,
    ) as { id: string } | undefined;
    const replacedDocumentIds = [...new Set(input.replaceDocumentIds ?? [])].filter(
      (replaceDocumentId) => replaceDocumentId !== documentId,
    );
    if (replacedDocumentIds.length > 0) {
      const foundRows = prepareCached(
        db,
        "SELECT id FROM documents WHERE id IN (SELECT value FROM json_each(?))",
      ).all(JSON.stringify(replacedDocumentIds)) as Array<{ id: string }>;
      const foundIds = new Set(foundRows.map((row) => row.id));
      for (const replaceDocumentId of replacedDocumentIds) {
        if (!foundIds.has(replaceDocumentId)) {
          throw new StorageError(
            `Document ${replaceDocumentId} to replace does not exist in documents`,
            { code: "schema_mismatch" },
          );
        }
      }
    }

    const replaced = existingDocument !== undefined || replacedDocumentIds.length > 0;
    const oldDocumentIds = [
      ...(existingDocument !== undefined ? [documentId] : []),
      ...replacedDocumentIds,
    ];
    const oldChunkRefs = context.wrap(() => getChunkRefsForDocuments(db, oldDocumentIds));
    const oldRefsByDocument = new Map<string, OldChunkRef[]>();
    for (const ref of oldChunkRefs) {
      const list = oldRefsByDocument.get(ref.documentId);
      const entry = { chunkId: ref.chunkId, vectorHash: ref.vectorHash };
      if (list === undefined) {
        oldRefsByDocument.set(ref.documentId, [entry]);
      } else {
        list.push(entry);
      }
    }
    const oldChunks: OldChunkRef[] =
      existingDocument !== undefined ? (oldRefsByDocument.get(documentId) ?? []) : [];
    const replacedOldChunks: ReplacedOldChunkRef[] = [];
    for (const replaceDocumentId of replacedDocumentIds) {
      for (const ref of oldRefsByDocument.get(replaceDocumentId) ?? []) {
        replacedOldChunks.push({ documentId: replaceDocumentId, ...ref });
      }
    }

    const oldContributions = readDocumentDigestContributions(db, oldDocumentIds);
    let digestState = readProjectionDigestState(db);
    for (const oldDocumentId of oldDocumentIds) {
      const contribution = oldContributions.get(oldDocumentId);
      if (contribution === undefined) {
        throw new StorageError(`Document digest state is missing for ${oldDocumentId}`, {
          code: "schema_mismatch",
        });
      }
      digestState = context.subtractDigestState(digestState, contribution);
    }

    if (replacedDocumentIds.length > 0) {
      prepareCached(db, "DELETE FROM documents WHERE id IN (SELECT value FROM json_each(?))").run(
        JSON.stringify(replacedDocumentIds),
      );
    }

    upsertDocumentRaw(db, input.document);
    replacePagesRaw(db, documentId, input.pages);
    replaceBlocksRaw(db, documentId, input.blocks);
    replaceTablesRaw(db, documentId, input.tables, input.cells);
    replaceChunksRaw(db, documentId, input.chunks);

    const orderedChunks = [...input.chunks].sort((left, right) => {
      if (left.chunkIndex !== right.chunkIndex) return left.chunkIndex - right.chunkIndex;
      if (left.id < right.id) return -1;
      if (left.id > right.id) return 1;
      return 0;
    });
    const newContribution = computeDocumentDigestContribution({
      document: { id: documentId, sourceHash: input.document.sourceHash },
      chunks: orderedChunks.map((chunk) => ({
        id: chunk.id,
        contentHash: chunk.contentHash,
        embeddingText: chunk.embeddingText,
      })),
    });
    digestState = addDigestContribution(digestState, newContribution);
    writeProjectionDigestState(db, digestState);
    writeDocumentDigestContribution(db, newContribution);

    const newLexicalRows = prepareDocumentLexicalRows(db, documentId);
    replaceDocumentLexicalRows(
      db,
      documentId,
      oldChunkRefs.map((ref) => ref.chunkId),
      newLexicalRows,
      {
        chunkHash: finalizeChunkHash(digestState),
        chunkCount: digestState.chunkCount,
      },
    );

    const corpusHash = finalizeCorpusHash(digestState);
    const chunkHash = finalizeChunkHash(digestState);
    const denseTextHash = finalizeDenseTextHash(digestState);
    const manifest: IndexManifest = {
      manifestVersion: 1,
      indexVersion: computeIndexVersion({
        embeddingModel: embedding.model,
        vectorStoreName: input.vectorStore.name,
        vectorStoreCollection: input.vectorStore.collection,
        corpusHash,
        chunkHash,
        denseTextHash,
        chunkingHash: input.chunkingHash,
        embeddingDimension: embedding.dimension,
      }),
      corpusHash,
      chunkHash,
      denseTextHash,
      chunking: input.chunking,
      chunkingHash: input.chunkingHash,
      embedding,
      vectorStore: input.vectorStore,
      lexical: {
        backend: LEXICAL_BACKEND,
        tokenizer: LEXICAL_TOKENIZER,
        k1: LEXICAL_BM25_K1,
        b: LEXICAL_BM25_B,
      },
      counts: { documents: digestState.documentCount, chunks: digestState.chunkCount },
      projections: input.projections,
      builtAt: utcNow(),
    };
    writeManifest(db, manifest);
    return { manifest, oldChunks, replaced, replacedOldChunks, replacedDocumentIds };
  });
}
