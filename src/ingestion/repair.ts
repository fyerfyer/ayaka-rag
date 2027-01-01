import type { VectorPointRef, VectorStore } from "../adapters.js";
import { EMBEDDING_DEFAULTS, PROJECTION_CONFIG, PROJECTION_VERSION } from "../config/index.js";
import type { IndexRepairReport } from "../contracts/documents.js";
import type { Chunk } from "../domain/chunks.js";
import { sha256Hex } from "../domain/ids.js";
import { IndexNotReadyError, VectorStoreError } from "../errors.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import {
  assertIndexCompatibleFor,
  buildIndexCompatibilityExpectationFromFields,
} from "../storage/index-compat.js";
import { IngestWriteLock } from "../storage/write-lock.js";
import { buildVectorRecords } from "./document.js";
import { validateEmbeddingVectors } from "./embedding-vectors.js";

export interface RepairVectorIndexOptions {
  dataDir: string;
  store: EvidenceStore;
  vectorStore: VectorStore;
  embedder: { embedDocuments(texts: string[]): Promise<number[][]> };
  embeddingModel: string;
  embeddingNormalize: boolean;
  embeddingMaxInputChars?: number;
  embeddingQueryPrefix?: string;
  embeddingDocumentPrefix?: string;
  embedBatchSize: number;
  upsertBatchSize: number;
  chunkingHash: string;
  lexical: { projectionIssue(options?: { chunkHash?: string }): string | null };
}

function refKey(ref: VectorPointRef): string {
  return `${ref.documentId}\u0000${ref.chunkId}\u0000${ref.vectorHash}`;
}

function indexMissing(message: string): IndexNotReadyError {
  return new IndexNotReadyError(message, { code: "index_missing" });
}

export async function repairVectorIndex(
  options: RepairVectorIndexOptions,
): Promise<IndexRepairReport> {
  const { store, vectorStore } = options;
  if (store.getManifest() === null) {
    throw indexMissing("Index manifest is missing; ingest documents before repairing");
  }
  if (store.counts().chunks === 0) {
    throw indexMissing("Index contains no chunks; ingest documents before repairing");
  }
  const lock = new IngestWriteLock(options.dataDir);
  return await lock.runExclusive("repair-index", async () => {
    const manifest = store.getManifest();
    if (manifest === null) {
      throw indexMissing("Index manifest is missing; ingest documents before repairing");
    }
    const chunks = store.getChunks();
    if (chunks.length === 0) {
      throw indexMissing("Index contains no chunks; ingest documents before repairing");
    }
    const hashes = store.canonicalHashes();
    if (
      hashes.corpusHash !== manifest.corpusHash ||
      hashes.chunkHash !== manifest.chunkHash ||
      hashes.denseTextHash !== manifest.denseTextHash
    ) {
      throw new IndexNotReadyError(
        "Index manifest hashes are stale; re-ingest documents before repairing the vector store",
        { code: "index_stale" },
      );
    }
    const counts = store.counts();
    if (
      manifest.counts.chunks !== chunks.length ||
      manifest.counts.documents !== counts.documents
    ) {
      throw new IndexNotReadyError(
        "Index manifest counts are stale; re-ingest documents before repairing the vector store",
        { code: "index_stale" },
      );
    }
    assertIndexCompatibleFor(
      manifest,
      buildIndexCompatibilityExpectationFromFields({
        embedding: {
          model: options.embeddingModel,
          normalize: options.embeddingNormalize,
          maxInputChars: options.embeddingMaxInputChars ?? EMBEDDING_DEFAULTS.maxInputChars,
          queryPrefix: options.embeddingQueryPrefix ?? EMBEDDING_DEFAULTS.queryPrefix,
          documentPrefix: options.embeddingDocumentPrefix ?? EMBEDDING_DEFAULTS.documentPrefix,
        },
        requirePositiveDimension: true,
        chunkingHash: options.chunkingHash,
        projectionVersion: PROJECTION_VERSION,
        projections: PROJECTION_CONFIG,
        vectorStore: { name: vectorStore.name, collection: vectorStore.collection },
      }),
    );

    const projectionIssue = options.lexical.projectionIssue({ chunkHash: hashes.chunkHash });
    if (projectionIssue !== null) {
      throw new IndexNotReadyError(`Lexical projection is not ready: ${projectionIssue}`, {
        code: "projection_missing",
      });
    }

    const listPointRefs = vectorStore.listPointRefs;
    if (typeof listPointRefs !== "function") {
      throw new VectorStoreError(
        `Vector store ${vectorStore.name} does not support listPointRefs; cannot repair the index`,
        { code: "operation_failed", retryable: false },
      );
    }

    const expectedByKey = new Map<string, Chunk>();
    for (const chunk of chunks) {
      const ref: VectorPointRef = {
        documentId: chunk.documentId,
        chunkId: chunk.id,
        vectorHash: sha256Hex(chunk.embeddingText),
      };
      expectedByKey.set(refKey(ref), chunk);
    }
    const expectedKeys = new Set(expectedByKey.keys());

    const actualRefs = await listPointRefs.call(vectorStore);
    const actualKeys = new Set<string>();
    const orphanByKey = new Map<string, VectorPointRef>();
    for (const ref of actualRefs) {
      const key = refKey(ref);
      actualKeys.add(key);
      if (!expectedKeys.has(key)) {
        orphanByKey.set(key, {
          documentId: ref.documentId,
          chunkId: ref.chunkId,
          vectorHash: ref.vectorHash,
        });
      }
    }
    const orphans = [...orphanByKey.values()];
    if (orphans.length > 0) {
      await vectorStore.delete(orphans);
    }

    const missingByDocument = new Map<string, Chunk[]>();
    for (const [key, chunk] of expectedByKey) {
      if (actualKeys.has(key)) continue;
      const group = missingByDocument.get(chunk.documentId);
      if (group === undefined) {
        missingByDocument.set(chunk.documentId, [chunk]);
      } else {
        group.push(chunk);
      }
    }

    let missingPointsReembedded = 0;
    for (const [documentId, documentChunks] of missingByDocument) {
      for (let offset = 0; offset < documentChunks.length; offset += options.embedBatchSize) {
        const batch = documentChunks.slice(offset, offset + options.embedBatchSize);
        const raw = await options.embedder.embedDocuments(
          batch.map((chunk) => chunk.embeddingText),
        );
        const vectors = validateEmbeddingVectors(raw, batch.length, manifest.embedding.dimension);
        const records = buildVectorRecords(documentId, batch, vectors);
        for (
          let upsertOffset = 0;
          upsertOffset < records.length;
          upsertOffset += options.upsertBatchSize
        ) {
          await vectorStore.upsert(
            records.slice(upsertOffset, upsertOffset + options.upsertBatchSize),
          );
        }
        missingPointsReembedded += batch.length;
      }
    }

    const finalCount = await vectorStore.count();
    if (finalCount !== chunks.length) {
      throw new VectorStoreError(
        `Vector store count ${finalCount} does not match expected point count ${chunks.length} after repair`,
        { code: "operation_failed", retryable: false },
      );
    }

    return {
      expectedPoints: chunks.length,
      existingPoints: actualRefs.length,
      orphanPointsDeleted: orphans.length,
      missingPointsReembedded,
    };
  });
}
