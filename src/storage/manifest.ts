import { StorageError } from "../errors.js";
import type { IndexManifest } from "../models.js";
import { utcNow } from "../models.js";
import { canonicalJson, type Db, parseJsonColumn } from "./sqlite.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseManifestJson(raw: string): IndexManifest {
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
