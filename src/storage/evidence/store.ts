import type { Block, Page } from "../../adapters.js";
import type { Table, TableCell, UserMetadata } from "../../contracts/documents.js";
import type { SearchFilters } from "../../contracts/retrieval.js";
import type { KBCounts } from "../../contracts/status.js";
import type { Chunk } from "../../domain/chunks.js";
import type { StoredDocument } from "../../domain/documents.js";
import type { IndexManifest } from "../../domain/manifest.js";
import { StorageError } from "../../errors.js";
import { errorMessage } from "../../logging.js";
import {
  type DigestState,
  type DocumentDigestContribution,
  subtractDigestContribution,
} from "../digests.js";
import type { Db } from "../sqlite.js";
import { withTransaction } from "../sqlite.js";
import {
  getAdjacentChunks,
  getAdjacentChunksBatch,
  getChunk,
  getChunkRefsForDocuments,
  getChunks,
  getChunksByIds,
  getTableRowChunks,
  getTableRowChunksBatch,
  replaceChunksRaw,
} from "./chunks.js";
import { commitDocument } from "./commit.js";
import { deleteDocuments } from "./delete.js";
import {
  getBlocks,
  getDocument,
  getDocumentByHash,
  getDocumentsByIds,
  getDocumentsBySourcePath,
  getDocumentsBySourcePaths,
  getPages,
  listDocuments,
  replaceBlocksRaw,
  replacePagesRaw,
  upsertDocumentRaw,
} from "./documents.js";
import {
  canonicalHashes,
  counts,
  getDocumentIdsByMetadata,
  getManifest,
  hasChunksMatchingFilters,
  setManifest,
} from "./stats.js";
import {
  getAllTableCells,
  getTable,
  getTableCells,
  getTableHeaderCells,
  getTables,
  getTablesByIds,
  replaceTablesRaw,
} from "./tables.js";
import type {
  AdjacentChunkRequest,
  CommitDocumentInput,
  CommitDocumentResult,
  DeleteDocumentsResult,
  EvidenceStoreContext,
  TableRowChunkRequest,
} from "./types.js";

export class EvidenceStore {
  private readonly db: Db;
  private readonly context: EvidenceStoreContext;

  constructor(db: Db) {
    this.db = db;
    this.context = {
      db,
      wrap: <T>(action: () => T): T => this.wrap(action),
      subtractDigestState: (state, contribution) => this.subtractDigestState(state, contribution),
    };
  }

  private wrap<T>(action: () => T): T {
    try {
      return action();
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError(`SQLite operation failed: ${errorMessage(error)}`, {
        code: "sqlite_error",
        cause: error,
      });
    }
  }

  private subtractDigestState(
    state: DigestState,
    contribution: DocumentDigestContribution,
  ): DigestState {
    try {
      return subtractDigestContribution(state, contribution);
    } catch (error) {
      throw new StorageError(`Projection digest state is inconsistent: ${errorMessage(error)}`, {
        code: "schema_mismatch",
        cause: error,
      });
    }
  }

  getDocument(documentId: string): StoredDocument | null {
    return this.wrap(() => getDocument(this.db, documentId));
  }

  getDocumentByHash(sourceHash: string): StoredDocument | null {
    return this.wrap(() => getDocumentByHash(this.db, sourceHash));
  }

  getDocumentsByIds(ids: readonly string[]): StoredDocument[] {
    return this.wrap(() => getDocumentsByIds(this.db, ids));
  }

  getDocumentsBySourcePaths(paths: readonly string[]): StoredDocument[] {
    return this.wrap(() => getDocumentsBySourcePaths(this.db, paths));
  }

  getDocumentsBySourcePath(sourcePath: string): StoredDocument[] {
    return this.wrap(() => getDocumentsBySourcePath(this.db, sourcePath));
  }

  getDocumentBySourcePath(sourcePath: string): StoredDocument | null {
    return this.getDocumentsBySourcePath(sourcePath)[0] ?? null;
  }

  listDocuments(): StoredDocument[] {
    return this.wrap(() => listDocuments(this.db));
  }

  upsertDocument(doc: StoredDocument): void {
    this.wrap(() => upsertDocumentRaw(this.db, doc));
  }

  replacePages(documentId: string, pages: Page[]): void {
    withTransaction(this.db, () => replacePagesRaw(this.db, documentId, pages));
  }

  getPages(documentId: string): Page[] {
    return this.wrap(() => getPages(this.db, documentId));
  }

  replaceBlocks(documentId: string, blocks: Block[]): void {
    withTransaction(this.db, () => replaceBlocksRaw(this.db, documentId, blocks));
  }

  getBlocks(documentId: string): Block[] {
    return this.wrap(() => getBlocks(this.db, documentId));
  }

  replaceTables(documentId: string, tables: Table[], cells: TableCell[]): void {
    withTransaction(this.db, () => replaceTablesRaw(this.db, documentId, tables, cells));
  }

  getTables(documentId?: string): Table[] {
    return this.wrap(() => getTables(this.db, documentId));
  }

  getTablesByIds(ids: readonly string[]): Table[] {
    return this.wrap(() => getTablesByIds(this.db, ids));
  }

  getTable(tableId: string): Table | null {
    return this.wrap(() => getTable(this.db, tableId));
  }

  getTableCells(tableId: string): TableCell[] {
    return this.wrap(() => getTableCells(this.db, tableId));
  }

  getTableHeaderCells(tableIds: readonly string[]): TableCell[] {
    return this.wrap(() => getTableHeaderCells(this.db, tableIds));
  }

  getAllTableCells(): TableCell[] {
    return this.wrap(() => getAllTableCells(this.db));
  }

  replaceChunks(documentId: string, chunks: Chunk[]): void {
    withTransaction(this.db, () => replaceChunksRaw(this.db, documentId, chunks));
  }

  getChunks(documentId?: string): Chunk[] {
    return this.wrap(() => getChunks(this.db, documentId));
  }

  getChunk(chunkId: string): Chunk | null {
    return this.wrap(() => getChunk(this.db, chunkId));
  }

  getChunksByIds(ids: readonly string[]): Chunk[] {
    return this.wrap(() => getChunksByIds(this.db, ids));
  }

  getChunkRefsForDocuments(
    documentIds: readonly string[],
  ): Array<{ documentId: string; chunkId: string; vectorHash: string }> {
    return this.wrap(() => getChunkRefsForDocuments(this.db, documentIds));
  }

  getAdjacentChunks(documentId: string, chunkIndex: number, window = 1): Chunk[] {
    return this.wrap(() => getAdjacentChunks(this.db, documentId, chunkIndex, window));
  }

  getAdjacentChunksBatch(requests: readonly AdjacentChunkRequest[]): Chunk[][] {
    return this.wrap(() => getAdjacentChunksBatch(this.db, requests));
  }

  getTableRowChunks(tableId: string, rowIndex: number, window = 1): Chunk[] {
    return this.wrap(() => getTableRowChunks(this.db, tableId, rowIndex, window));
  }

  getTableRowChunksBatch(requests: readonly TableRowChunkRequest[]): Chunk[][] {
    return this.wrap(() => getTableRowChunksBatch(this.db, requests));
  }

  hasChunksMatchingFilters(filters: SearchFilters): boolean {
    return hasChunksMatchingFilters(this.db, filters, (action) => this.wrap(action));
  }

  getDocumentIdsByMetadata(metadata: UserMetadata): string[] {
    return getDocumentIdsByMetadata(this.db, metadata, (action) => this.wrap(action));
  }

  counts(): KBCounts {
    return this.wrap(() => counts(this.db));
  }

  canonicalHashes(): { corpusHash: string; chunkHash: string; denseTextHash: string } {
    return this.wrap(() => canonicalHashes(this.db));
  }

  corpusHash(): string {
    return this.canonicalHashes().corpusHash;
  }

  chunkHash(): string {
    return this.canonicalHashes().chunkHash;
  }

  denseTextHash(): string {
    return this.canonicalHashes().denseTextHash;
  }

  getManifest(): IndexManifest | null {
    return this.wrap(() => getManifest(this.db));
  }

  setManifest(manifest: IndexManifest): void {
    this.wrap(() => setManifest(this.db, manifest));
  }

  commitDocument(
    input: CommitDocumentInput & { replaceDocumentIds?: string[] },
  ): CommitDocumentResult {
    return commitDocument(this.context, input);
  }

  deleteDocuments(documentIds: string[]): DeleteDocumentsResult {
    return deleteDocuments(this.context, documentIds);
  }
}
