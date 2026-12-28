import { StorageError } from "../errors.js";
import type { IndexManifest } from "../models.js";
import { utcNow } from "../models.js";
import { canonicalJson, type Db, parseJsonColumn } from "./sqlite.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isProjectionObject(value: unknown): boolean {
  if (!isRecord(value) || typeof value.version !== "string") return false;
  const table = value.table;
  const multimodal = value.multimodal;
  if (
    !isRecord(table) ||
    typeof table.strategy !== "string" ||
    !isFiniteNumber(table.schemaMaxChars) ||
    !isFiniteNumber(table.rowMaxChars) ||
    !isFiniteNumber(table.cellMaxChars) ||
    !isFiniteNumber(table.maxRowsPerTable) ||
    !isFiniteNumber(table.maxCellsPerTable)
  ) {
    return false;
  }
  return (
    isRecord(multimodal) &&
    typeof multimodal.strategy === "string" &&
    typeof multimodal.fallbackChunkType === "string" &&
    isFiniteNumber(multimodal.maxBoundImagesPerChunk) &&
    isFiniteNumber(multimodal.maxBindingChars)
  );
}

function parseManifestJson(raw: string): IndexManifest {
  const parsed = parseJsonColumn<unknown>(raw, "index_manifest.manifest_json");
  if (
    !isRecord(parsed) ||
    parsed.manifestVersion !== 1 ||
    typeof parsed.indexVersion !== "string" ||
    typeof parsed.corpusHash !== "string" ||
    typeof parsed.chunkHash !== "string" ||
    typeof parsed.denseTextHash !== "string" ||
    typeof parsed.chunkingHash !== "string" ||
    typeof parsed.builtAt !== "string" ||
    !isRecord(parsed.chunking) ||
    !isRecord(parsed.embedding) ||
    !isRecord(parsed.vectorStore) ||
    !isRecord(parsed.lexical) ||
    !isRecord(parsed.counts)
  ) {
    throw new StorageError("Invalid index manifest JSON", { code: "schema_mismatch" });
  }
  if (parsed.projections !== undefined && !isProjectionObject(parsed.projections)) {
    throw new StorageError("Invalid index manifest projections metadata", {
      code: "schema_mismatch",
    });
  }
  const embedding = parsed.embedding as Record<string, unknown>;
  if (
    (embedding.maxInputChars !== undefined &&
      (!isFiniteNumber(embedding.maxInputChars) || embedding.maxInputChars <= 0)) ||
    (embedding.queryPrefix !== undefined && typeof embedding.queryPrefix !== "string") ||
    (embedding.documentPrefix !== undefined && typeof embedding.documentPrefix !== "string")
  ) {
    throw new StorageError("Invalid index manifest embedding metadata", {
      code: "schema_mismatch",
    });
  }
  return parsed as unknown as IndexManifest;
}

export function readManifest(db: Db): IndexManifest | null {
  const row = db.prepare("SELECT manifest_json FROM index_manifest WHERE id = 1").get() as
    | { manifest_json: string }
    | undefined;
  if (!row) return null;
  return parseManifestJson(row.manifest_json);
}

export function writeManifest(db: Db, manifest: IndexManifest): void {
  db.prepare(
    `INSERT INTO index_manifest (id, manifest_json, updated_at)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       manifest_json = excluded.manifest_json,
       updated_at = excluded.updated_at`,
  ).run(canonicalJson(manifest), utcNow());
}
