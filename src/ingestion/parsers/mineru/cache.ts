import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ParserSource } from "../../../adapters.js";
import { sha256Hex } from "../../../domain/ids.js";
import { ParserError } from "../../../errors.js";
import { clipText } from "../../../logging.js";
import { MAX_DETAIL_CHARS } from "./constants.js";
import type { OutputData } from "./outputs.js";
import { errorText, isRecord } from "./protocol.js";

export interface CacheMetadata {
  taskId: string;
  rawStatus: string;
  parserVersion: string;
}

interface CacheFileEntry {
  name: string;
  sha256: string;
  bytes: number;
}

interface CachedPayload {
  outputs: Map<string, OutputData>;
  metadata: CacheMetadata;
}

function cacheFileName(outputName: string): string {
  const cleaned = outputName.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const base = cleaned.length > 0 ? cleaned : "output";
  return base.endsWith(".json") ? base : `${base}.json`;
}

export function readCache(
  root: string,
  source: ParserSource,
  fingerprint: string,
): CachedPayload | null {
  try {
    const manifestPath = path.join(root, "manifest.json");
    if (!existsSync(manifestPath)) return null;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
    if (!isRecord(manifest) || !isRecord(manifest.files) || !isRecord(manifest.metadata)) {
      return null;
    }
    const meta = manifest.metadata;
    if (
      typeof meta.taskId !== "string" ||
      typeof meta.rawStatus !== "string" ||
      typeof meta.parserVersion !== "string"
    ) {
      return null;
    }
    if (meta.sourceHash !== undefined && meta.sourceHash !== source.sourceHash) return null;
    if (meta.parserFingerprint !== undefined && meta.parserFingerprint !== fingerprint) {
      return null;
    }

    const outputs = new Map<string, OutputData>();
    for (const [outputName, entry] of Object.entries(manifest.files)) {
      if (!isRecord(entry)) return null;
      const name = entry.name;
      const sha = entry.sha256;
      const bytes = entry.bytes;
      if (
        typeof name !== "string" ||
        name.length === 0 ||
        path.basename(name) !== name ||
        name === "." ||
        name === ".."
      ) {
        return null;
      }
      if (typeof sha !== "string" || !/^[0-9a-f]{64}$/i.test(sha)) return null;
      if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) return null;
      const data = readFileSync(path.join(root, name));
      if (data.byteLength !== bytes) return null;
      if (sha256Hex(data) !== sha.toLowerCase()) return null;
      outputs.set(outputName, { bytes: new Uint8Array(data), text: data.toString("utf8") });
    }
    if (outputs.size === 0) return null;
    return {
      outputs,
      metadata: {
        taskId: meta.taskId,
        rawStatus: meta.rawStatus,
        parserVersion: meta.parserVersion,
      },
    };
  } catch (error) {
    // Corrupted or unreadable cache entries are treated as misses and overwritten.
    void error;
    return null;
  }
}

export function writeCache(
  root: string,
  source: ParserSource,
  fingerprint: string,
  outputs: Map<string, OutputData>,
  metadata: CacheMetadata,
): void {
  const parent = path.dirname(root);
  const tempDir = path.join(parent, `.${path.basename(root)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    mkdirSync(tempDir, { recursive: true });
    const files: Record<string, CacheFileEntry> = {};
    for (const [outputName, output] of outputs) {
      const name = cacheFileName(outputName);
      const bytes = Buffer.from(output.bytes);
      writeFileSync(path.join(tempDir, name), bytes);
      files[outputName] = {
        name,
        sha256: sha256Hex(output.bytes),
        bytes: bytes.byteLength,
      };
    }
    const manifest = {
      files,
      metadata: {
        taskId: metadata.taskId,
        rawStatus: metadata.rawStatus,
        parserVersion: metadata.parserVersion,
        sourceHash: source.sourceHash,
        parserFingerprint: fingerprint,
      },
    };
    writeFileSync(path.join(tempDir, "manifest.json"), JSON.stringify(manifest, null, 2));
    if (existsSync(root)) rmSync(root, { recursive: true, force: true });
    renameSync(tempDir, root);
  } catch (error) {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Preserve the original cache write failure.
    }
    throw new ParserError(
      `Failed to write MinerU cache at ${root}: ${clipText(errorText(error), MAX_DETAIL_CHARS)}`,
      {
        code: "parse_failed",
        retryable: false,
        cause: error,
      },
    );
  }
}
