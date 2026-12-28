import type {
  CollectionSpec,
  VectorFilters,
  VectorHit,
  VectorPayload,
  VectorQuery,
  VectorRecord,
  VectorStore,
} from "../../src/indexing/vectorstores/types.js";

export interface FakeVectorStoreOptions {
  name?: string;
  collection?: string | null;
}

export interface FakeVectorStoreCalls {
  ensureCollection: CollectionSpec[];
  upsert: VectorRecord[][];
  search: VectorQuery[];
  delete: Array<Array<{ documentId: string; chunkId: string; vectorHash: string }>>;
  count: number;
  listPointRefs: number;
  close: number;
}

interface StoredPoint {
  documentId: string;
  chunkId: string;
  vectorHash: string;
  vector: number[];
  payload: VectorPayload;
}

function clonePayload(payload: VectorPayload): VectorPayload {
  return {
    ...payload,
    pages: [...payload.pages],
    sectionPath: [...payload.sectionPath],
    blockIds: [...payload.blockIds],
    cellIds: [...payload.cellIds],
    headerPath: [...payload.headerPath],
  };
}

function cosineSimilarity(left: number[], right: number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const value = left[index] ?? 0;
    leftNorm += value * value;
  }
  for (let index = 0; index < right.length; index += 1) {
    const value = right[index] ?? 0;
    rightNorm += value * value;
  }
  for (let index = 0; index < length; index += 1) {
    dot += (left[index] ?? 0) * (right[index] ?? 0);
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}

function matchesFilters(payload: VectorPayload, filters: VectorFilters | undefined): boolean {
  if (filters === undefined) return true;
  if (filters.documentIds !== undefined && !filters.documentIds.includes(payload.documentId)) {
    return false;
  }
  if (filters.chunkTypes !== undefined && !filters.chunkTypes.includes(payload.chunkType)) {
    return false;
  }
  if (filters.excludeChunkTypes?.includes(payload.chunkType)) {
    return false;
  }
  if (filters.pages !== undefined) {
    const anyPage = filters.pages.some((page) => payload.pages.includes(page));
    if (!anyPage) return false;
  }
  return true;
}

export class FakeVectorStore implements VectorStore {
  readonly name: string;
  collection: string | null;

  searchError: Error | null = null;
  countError: Error | null = null;
  listPointRefsError: Error | null = null;
  upsertError: Error | null = null;
  upsertFailOnCall: number | null = null;
  deleteError: Error | null = null;
  ensureCollectionError: Error | null = null;
  private upsertAttempts = 0;

  readonly calls: FakeVectorStoreCalls = {
    ensureCollection: [],
    upsert: [],
    search: [],
    delete: [],
    count: 0,
    listPointRefs: 0,
    close: 0,
  };

  readonly points = new Map<string, StoredPoint>();

  constructor(options: FakeVectorStoreOptions = {}) {
    this.name = options.name ?? "fake-vector";
    this.collection = options.collection === undefined ? "fake_chunks" : options.collection;
  }

  private pointKey(documentId: string, chunkId: string, vectorHash: string): string {
    return `${documentId}:${chunkId}:${vectorHash}`;
  }

  async ensureCollection(spec: CollectionSpec): Promise<void> {
    this.calls.ensureCollection.push({ ...spec });
    if (this.ensureCollectionError !== null) throw this.ensureCollectionError;
    this.collection = spec.name;
  }

  async upsert(records: VectorRecord[]): Promise<void> {
    this.calls.upsert.push(
      records.map((record) => ({
        ...record,
        vector: [...record.vector],
        payload: clonePayload(record.payload),
      })),
    );
    this.upsertAttempts += 1;
    if (
      this.upsertError !== null &&
      (this.upsertFailOnCall === null || this.upsertAttempts === this.upsertFailOnCall)
    ) {
      throw this.upsertError;
    }
    for (const record of records) {
      this.points.set(this.pointKey(record.documentId, record.chunkId, record.vectorHash), {
        documentId: record.documentId,
        chunkId: record.chunkId,
        vectorHash: record.vectorHash,
        vector: [...record.vector],
        payload: clonePayload(record.payload),
      });
    }
  }

  async search(query: VectorQuery): Promise<VectorHit[]> {
    this.calls.search.push({
      vector: [...query.vector],
      topK: query.topK,
      ...(query.filters === undefined ? {} : { filters: query.filters }),
    });
    if (this.searchError !== null) throw this.searchError;
    const topK = Math.trunc(query.topK);
    if (!Number.isFinite(topK) || topK <= 0) return [];
    const results: Array<{ chunkId: string; vectorHash: string; score: number }> = [];
    for (const point of this.points.values()) {
      if (!matchesFilters(point.payload, query.filters)) continue;
      results.push({
        chunkId: point.chunkId,
        vectorHash: point.vectorHash,
        score: cosineSimilarity(query.vector, point.vector),
      });
    }
    results.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (left.chunkId < right.chunkId) return -1;
      if (left.chunkId > right.chunkId) return 1;
      if (left.vectorHash < right.vectorHash) return -1;
      if (left.vectorHash > right.vectorHash) return 1;
      return 0;
    });
    return results.slice(0, topK);
  }

  async delete(
    refs: Array<{ documentId: string; chunkId: string; vectorHash: string }>,
  ): Promise<void> {
    this.calls.delete.push(refs.map((ref) => ({ ...ref })));
    if (this.deleteError !== null) throw this.deleteError;
    for (const ref of refs) {
      this.points.delete(this.pointKey(ref.documentId, ref.chunkId, ref.vectorHash));
    }
  }

  async count(): Promise<number> {
    this.calls.count += 1;
    if (this.countError !== null) throw this.countError;
    return this.points.size;
  }

  async listPointRefs(): Promise<
    Array<{ documentId: string; chunkId: string; vectorHash: string }>
  > {
    this.calls.listPointRefs += 1;
    if (this.listPointRefsError !== null) throw this.listPointRefsError;
    return [...this.points.values()].map((point) => ({
      documentId: point.documentId,
      chunkId: point.chunkId,
      vectorHash: point.vectorHash,
    }));
  }

  async close(): Promise<void> {
    this.calls.close += 1;
  }

  resetCalls(): void {
    this.calls.ensureCollection.length = 0;
    this.calls.upsert.length = 0;
    this.calls.search.length = 0;
    this.calls.delete.length = 0;
    this.calls.count = 0;
    this.calls.listPointRefs = 0;
    this.calls.close = 0;
    this.upsertAttempts = 0;
  }

  clear(): void {
    this.points.clear();
  }
}
