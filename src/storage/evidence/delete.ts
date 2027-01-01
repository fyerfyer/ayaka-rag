import { utcNow } from "../../domain/ids.js";
import type { IndexManifest } from "../../domain/manifest.js";
import { StorageError } from "../../errors.js";
import {
  readDocumentDigestContributions,
  readProjectionDigestState,
  writeProjectionDigestState,
} from "../digest-state.js";
import { finalizeChunkHash, finalizeCorpusHash, finalizeDenseTextHash } from "../digests.js";
import { replaceDocumentLexicalRows } from "../lexical-projection.js";
import { computeIndexVersion, writeManifest } from "../manifest.js";
import { prepareCached, withTransaction } from "../sqlite.js";
import { getChunkRefsForDocuments } from "./chunks.js";
import { getDocumentsByIds } from "./documents.js";
import { getManifest } from "./stats.js";
import type { DeleteDocumentsResult, EvidenceStoreContext } from "./types.js";

export function deleteDocuments(
  context: EvidenceStoreContext,
  documentIds: string[],
): DeleteDocumentsResult {
  const { db } = context;
  return withTransaction(db, () => {
    const uniqueIds = [...new Set(documentIds)];
    if (uniqueIds.length === 0) return { deleted: [], vectorRefs: [] };
    const deleted = context.wrap(() => getDocumentsByIds(db, uniqueIds));
    if (deleted.length === 0) return { deleted: [], vectorRefs: [] };
    const existingIds = deleted.map((document) => document.id);

    const contributions = readDocumentDigestContributions(db, existingIds);
    let digestState = readProjectionDigestState(db);
    for (const documentId of existingIds) {
      const contribution = contributions.get(documentId);
      if (contribution === undefined) {
        throw new StorageError(`Document digest state is missing for ${documentId}`, {
          code: "schema_mismatch",
        });
      }
      digestState = context.subtractDigestState(digestState, contribution);
    }

    const vectorRefs = context.wrap(() => getChunkRefsForDocuments(db, existingIds));
    const chunkIdsByDocument = new Map<string, string[]>();
    for (const ref of vectorRefs) {
      const list = chunkIdsByDocument.get(ref.documentId);
      if (list === undefined) {
        chunkIdsByDocument.set(ref.documentId, [ref.chunkId]);
      } else {
        list.push(ref.chunkId);
      }
    }

    writeProjectionDigestState(db, digestState);
    prepareCached(db, "DELETE FROM documents WHERE id IN (SELECT value FROM json_each(?))").run(
      JSON.stringify(existingIds),
    );

    const chunkHash = finalizeChunkHash(digestState);
    for (const document of deleted) {
      const chunkIds = chunkIdsByDocument.get(document.id) ?? [];
      if (chunkIds.length === 0) continue;
      replaceDocumentLexicalRows(db, document.id, chunkIds, [], {
        chunkHash,
        chunkCount: digestState.chunkCount,
      });
    }

    if (digestState.chunkCount === 0) {
      prepareCached(db, "DELETE FROM index_manifest WHERE id = 1").run();
      return { deleted, vectorRefs };
    }

    const existingManifest = context.wrap(() => getManifest(db));
    if (existingManifest === null) {
      throw new StorageError(
        "Index manifest is missing; cannot update manifest after document deletion",
        { code: "schema_mismatch" },
      );
    }
    const corpusHash = finalizeCorpusHash(digestState);
    const denseTextHash = finalizeDenseTextHash(digestState);
    const manifest: IndexManifest = {
      ...existingManifest,
      indexVersion: computeIndexVersion({
        embeddingModel: existingManifest.embedding.model,
        vectorStoreName: existingManifest.vectorStore.name,
        vectorStoreCollection: existingManifest.vectorStore.collection,
        corpusHash,
        chunkHash,
        denseTextHash,
        chunkingHash: existingManifest.chunkingHash,
        embeddingDimension: existingManifest.embedding.dimension,
      }),
      corpusHash,
      chunkHash,
      denseTextHash,
      counts: { documents: digestState.documentCount, chunks: digestState.chunkCount },
      builtAt: utcNow(),
    };
    writeManifest(db, manifest);
    return { deleted, vectorRefs };
  });
}
