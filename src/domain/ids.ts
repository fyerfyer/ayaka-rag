import { createHash } from "node:crypto";

export function utcNow(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function stableHash(...parts: unknown[]): string {
  return stableHashWithLength(16, ...parts);
}

export function stableHashWithLength(length: number, ...parts: unknown[]): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(String(part), "utf8");
    hash.update(Buffer.from([0]));
  }
  return hash.digest("hex").slice(0, length);
}

export function makeDocumentId(sourceHash: string): string {
  return `doc-${sourceHash.slice(0, 16)}`;
}

function documentSuffix(documentId: string): string {
  return documentId.replace(/^doc-/, "").slice(0, 8);
}

export function makeBlockId(documentId: string, pageIndex: number, orderIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `b-${suffix}-${String(pageIndex).padStart(4, "0")}-${String(orderIndex).padStart(4, "0")}`;
}

export function makeTableId(documentId: string, pageIndex: number, orderIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `t-${suffix}-${String(pageIndex).padStart(4, "0")}-${String(orderIndex).padStart(4, "0")}`;
}

export function makeFigureId(documentId: string, pageIndex: number, orderIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `fig-${suffix}-${String(pageIndex).padStart(4, "0")}-${String(orderIndex).padStart(4, "0")}`;
}

export function makeTableCellId(tableId: string, rowIndex: number, colIndex: number): string {
  return `${tableId}-r${String(rowIndex).padStart(4, "0")}c${String(colIndex).padStart(4, "0")}`;
}

export function makeChunkId(documentId: string, chunkIndex: number): string {
  const suffix = documentSuffix(documentId);
  return `c-${suffix}-${String(chunkIndex).padStart(5, "0")}`;
}

export function makeChunkContentHash(text: string): string {
  return sha256Hex(text);
}

export function normalizeTextKey(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}
