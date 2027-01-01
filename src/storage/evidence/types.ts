import type { Block, Page } from "../../adapters.js";
import type { Table, TableCell } from "../../contracts/documents.js";
import type { Chunk } from "../../domain/chunks.js";
import type { StoredDocument } from "../../domain/documents.js";
import type { IndexManifest, IndexProjectionInfo } from "../../domain/manifest.js";
import type { DigestState, DocumentDigestContribution } from "../digests.js";
import type { Db } from "../sqlite.js";

export interface CommitDocumentInput {
  document: StoredDocument;
  pages: Page[];
  blocks: Block[];
  tables: Table[];
  cells: TableCell[];
  chunks: Chunk[];
  chunking: IndexManifest["chunking"];
  chunkingHash: string;
  embedding: IndexManifest["embedding"];
  vectorStore: IndexManifest["vectorStore"];
  projections: IndexProjectionInfo;
}

export interface AdjacentChunkRequest {
  documentId: string;
  chunkIndex: number;
  window: number;
}

export interface TableRowChunkRequest {
  tableId: string;
  rowIndex: number;
  window: number;
}

export interface OldChunkRef {
  chunkId: string;
  vectorHash: string;
}

export interface ReplacedOldChunkRef {
  documentId: string;
  chunkId: string;
  vectorHash: string;
}

export interface CommitDocumentResult {
  manifest: IndexManifest;
  oldChunks: OldChunkRef[];
  replaced: boolean;
  replacedOldChunks: ReplacedOldChunkRef[];
  replacedDocumentIds: string[];
}

export interface DeleteDocumentsResult {
  deleted: StoredDocument[];
  vectorRefs: Array<{ documentId: string; chunkId: string; vectorHash: string }>;
}

export interface EvidenceStoreContext {
  readonly db: Db;
  wrap<T>(action: () => T): T;
  subtractDigestState(state: DigestState, contribution: DocumentDigestContribution): DigestState;
}
