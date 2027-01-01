import type { ParseResult, SourceRef, VectorRecord } from "../adapters.js";
import type { UserMetadata } from "../contracts/documents.js";
import type { Chunk } from "../domain/chunks.js";
import type { StoredDocument } from "../domain/documents.js";
import { sha256Hex, utcNow } from "../domain/ids.js";
import { EmbeddingError } from "../errors.js";

function stripFinalExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) return filename;
  return filename.slice(0, dotIndex);
}

function pageRange(pageStart: number, pageEnd: number): number[] {
  const pages: number[] = [];
  if (pageEnd < pageStart) return pages;
  for (let page = pageStart; page <= pageEnd; page += 1) pages.push(page);
  return pages;
}

export function buildDocument(input: {
  documentId: string;
  version: number;
  ref: SourceRef;
  sourceHash: string;
  fingerprint: string;
  parseResult: ParseResult;
  userMetadata: UserMetadata;
}): StoredDocument {
  const { parseResult } = input;
  return {
    id: input.documentId,
    version: input.version,
    sourcePath: input.ref.path,
    sourceHash: input.sourceHash,
    filename: input.ref.filename,
    title: parseResult.title || stripFinalExtension(input.ref.filename),
    pageCount: parseResult.pages.length,
    parserVersion: parseResult.parserVersion,
    parserFingerprint: input.fingerprint,
    normalizerVersion: parseResult.normalizerVersion,
    createdAt: utcNow(),
    metadata: parseResult.metadata ?? {},
    userMetadata: { ...input.userMetadata },
  };
}

export function buildVectorRecords(
  documentId: string,
  chunks: Chunk[],
  vectors: number[][],
): VectorRecord[] {
  return chunks.map((chunk, index) => {
    const vector = vectors[index];
    if (vector === undefined) {
      throw new EmbeddingError(`Missing embedding vector for chunk ${chunk.id}`, {
        code: "invalid_response",
        retryable: false,
      });
    }
    const vectorHash = sha256Hex(chunk.embeddingText);
    return {
      documentId,
      chunkId: chunk.id,
      vectorHash,
      vector,
      payload: {
        documentId,
        chunkId: chunk.id,
        vectorHash,
        chunkType: chunk.chunkType,
        pages: pageRange(chunk.pageStart, chunk.pageEnd),
        chunkIndex: chunk.chunkIndex,
        sectionPath: [...chunk.sectionPath],
        blockIds: [...chunk.blockIds],
        tableId: chunk.tableId,
        rowIndex: chunk.rowIndex,
        cellIds: [...chunk.cellIds],
        headerPath: [...chunk.headerPath],
        unit: chunk.unit,
      },
    };
  });
}
