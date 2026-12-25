import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StorageError } from "../errors.js";
import type { ImageAsset } from "../models.js";
import { errorMessage } from "./sqlite.js";

const FALLBACK_FILENAME = "source.bin";

function stripControlCharacters(value: string): string {
  let result = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) continue;
    result += char;
  }
  return result;
}

function sanitizeSegment(value: string, fallback: string): string {
  const base = value
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part.length > 0 && part !== "." && part !== "..")
    .pop();
  const cleaned = stripControlCharacters(base ?? "").trim();
  if (cleaned.length === 0 || cleaned === "." || cleaned === "..") return fallback;
  return cleaned;
}

function sanitizeFilename(value: string): string {
  return sanitizeSegment(value, FALLBACK_FILENAME);
}

export class ArtifactStore {
  readonly parseCacheDir: string;
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.parseCacheDir = path.join(this.dataDir, "cache", "mineru");
  }

  saveSource(documentId: string, filename: string, bytes: Uint8Array): string {
    const dir = path.join(
      this.dataDir,
      "artifacts",
      "sources",
      sanitizeSegment(documentId, "document"),
    );
    const target = path.join(dir, sanitizeFilename(filename));
    this.writeAtomic(target, bytes);
    return target;
  }

  saveImageAssets(documentId: string, assets: ImageAsset[]): void {
    const dir = path.join(
      this.dataDir,
      "artifacts",
      "assets",
      sanitizeSegment(documentId, "document"),
    );
    mkdirSync(dir, { recursive: true });
    for (const asset of assets) {
      this.writeAtomic(path.join(dir, sanitizeFilename(asset.name)), asset.data);
    }
  }

  private writeAtomic(target: string, bytes: Uint8Array): void {
    const dir = path.dirname(target);
    const temp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(temp, bytes);
      renameSync(temp, target);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Preserve the original write failure.
      }
      throw new StorageError(`Failed to write artifact ${target}: ${errorMessage(error)}`, {
        code: "artifact_error",
        cause: error,
      });
    }
  }
}
