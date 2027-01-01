import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { ImageAsset } from "../adapters.js";
import { InvalidArgumentError, StorageError } from "../errors.js";
import { errorMessage } from "../logging.js";
import { imageMimeTypeForPath } from "../media-types.js";

const FALLBACK_FILENAME = "source.bin";

export function assertSafePathSegment(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidArgumentError(`${label} must be a non-empty string`);
  }
  if (value.includes("/") || value.includes("\\") || value.includes("..") || value === ".") {
    throw new InvalidArgumentError(
      `${label} must be a safe path segment without path separators or '..'`,
    );
  }
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      throw new InvalidArgumentError(`${label} must not contain control characters`);
    }
  }
}

function assertInsideDirectory(baseDir: string, target: string, label: string): void {
  const relative = path.relative(baseDir, target);
  if (
    relative.length === 0 ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new InvalidArgumentError(`${label} path escapes its artifact directory`);
  }
}

function isErrnoCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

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

export function sanitizeImageAssetName(value: string): string {
  return sanitizeSegment(value, FALLBACK_FILENAME);
}

export function assignUniqueImageAssetNames(assets: readonly ImageAsset[]): ImageAsset[] {
  const used = new Set<string>();
  return assets.map((asset) => {
    const sanitized = sanitizeImageAssetName(asset.name);
    let candidate = sanitized;
    if (used.has(candidate)) {
      const extension = path.extname(candidate);
      const stem = extension.length > 0 ? candidate.slice(0, -extension.length) : candidate;
      const numbered = /^(.*)-(\d+)$/.exec(stem);
      const base = numbered?.[1] ?? stem;
      let suffix = numbered?.[2] === undefined ? 2 : Number(numbered[2]) + 1;
      do {
        candidate = `${base}-${suffix}${extension}`;
        suffix += 1;
      } while (used.has(candidate));
    }
    used.add(candidate);
    return candidate === asset.name ? asset : { ...asset, name: candidate };
  });
}

export class ArtifactStore {
  readonly parseCacheDir: string;
  readonly dataDir: string;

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

  stageSubmission(filename: string, bytes: Uint8Array): string {
    if (!(bytes instanceof Uint8Array)) {
      throw new InvalidArgumentError("staged submission bytes must be a Uint8Array");
    }
    const dir = path.join(this.dataDir, "cache", "submissions", randomUUID());
    const target = path.join(dir, sanitizeFilename(filename));
    this.writeAtomic(target, bytes);
    return target;
  }

  removeStagedSubmission(stagedPath: string): void {
    const submissionsRoot = path.resolve(this.dataDir, "cache", "submissions");
    const target = path.resolve(stagedPath);
    const relative = path.relative(submissionsRoot, target);
    if (
      relative.length === 0 ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    ) {
      throw new InvalidArgumentError("staged submission path escapes the submissions directory");
    }
    try {
      const parent = path.dirname(target);
      if (path.dirname(parent) === submissionsRoot) {
        rmSync(parent, { recursive: true, force: true });
      } else {
        rmSync(target, { recursive: true, force: true });
      }
    } catch (error) {
      throw new StorageError(
        `Failed to remove staged submission ${stagedPath}: ${errorMessage(error)}`,
        { code: "artifact_error", cause: error },
      );
    }
  }

  sweepUnreferencedStagedSubmissions(referencedReadPaths: ReadonlySet<string>): void {
    const submissionsRoot = path.resolve(this.dataDir, "cache", "submissions");
    const referencedDirs = new Set<string>();
    for (const stagedPath of referencedReadPaths) {
      const target = path.resolve(stagedPath);
      const relative = path.relative(submissionsRoot, target);
      if (
        relative.length === 0 ||
        relative === ".." ||
        relative.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relative)
      ) {
        continue;
      }
      const firstSegment = relative.split(path.sep)[0];
      if (firstSegment !== undefined && firstSegment.length > 0) {
        referencedDirs.add(firstSegment);
      }
    }
    let entries: Dirent[];
    try {
      entries = readdirSync(submissionsRoot, { withFileTypes: true });
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return;
      throw new StorageError(
        `Failed to scan staged submissions ${submissionsRoot}: ${errorMessage(error)}`,
        { code: "artifact_error", cause: error },
      );
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || referencedDirs.has(entry.name)) continue;
      try {
        rmSync(path.join(submissionsRoot, entry.name), { recursive: true, force: true });
      } catch (error) {
        throw new StorageError(
          `Failed to remove unreferenced staged submission ${entry.name}: ${errorMessage(error)}`,
          { code: "artifact_error", cause: error },
        );
      }
    }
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
      this.writeAtomic(path.join(dir, sanitizeImageAssetName(asset.name)), asset.data);
    }
  }

  readImageAsset(
    documentId: string,
    assetName: string,
  ): { data: Uint8Array; mimeType: string; name: string } | null {
    assertSafePathSegment(documentId, "documentId");
    assertSafePathSegment(assetName, "assetName");
    const assetsRoot = path.resolve(this.dataDir, "artifacts", "assets");
    const documentDir = path.resolve(assetsRoot, documentId);
    assertInsideDirectory(assetsRoot, documentDir, "documentId");
    const target = path.resolve(documentDir, assetName);
    assertInsideDirectory(documentDir, target, "assetName");
    let raw: Buffer;
    try {
      let assetsRootReal: string;
      let documentDirReal: string;
      try {
        assetsRootReal = realpathSync(assetsRoot);
        documentDirReal = realpathSync(documentDir);
      } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return null;
        throw error;
      }
      assertInsideDirectory(assetsRootReal, documentDirReal, "documentId");
      const targetStat = lstatSync(target);
      if (!targetStat.isFile() || targetStat.isSymbolicLink()) return null;
      const targetReal = realpathSync(target);
      assertInsideDirectory(documentDirReal, targetReal, "assetName");
      raw = readFileSync(targetReal);
    } catch (error) {
      if (error instanceof InvalidArgumentError) throw error;
      if (isErrnoCode(error, "ENOENT")) return null;
      throw new StorageError(`Failed to read image asset ${assetName}: ${errorMessage(error)}`, {
        code: "artifact_error",
        cause: error,
      });
    }
    return {
      data: new Uint8Array(raw),
      mimeType: imageMimeTypeForPath(assetName),
      name: assetName,
    };
  }

  removeDocumentArtifacts(documentId: string): void {
    assertSafePathSegment(documentId, "documentId");
    const roots = ["sources", "assets"] as const;
    for (const kind of roots) {
      const baseDir = path.resolve(this.dataDir, "artifacts", kind);
      const target = path.resolve(baseDir, documentId);
      assertInsideDirectory(baseDir, target, "documentId");
      try {
        rmSync(target, { recursive: true, force: true });
      } catch (error) {
        throw new StorageError(
          `Failed to remove ${kind} artifacts for document ${documentId}: ${errorMessage(error)}`,
          { code: "artifact_error", cause: error },
        );
      }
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
