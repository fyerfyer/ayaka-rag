import type { Dirent, Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Parser, SourceRef } from "../adapters.js";
import type { UserMetadata } from "../contracts/documents.js";
import type { IngestErrorInfo } from "../contracts/jobs.js";
import { InvalidArgumentError } from "../errors.js";
import { errorMessage } from "../logging.js";
import { inferMimeTypeFromFilename } from "../media-types.js";
import type { IngestInput } from "./inputs.js";

export interface DiscoveredSource {
  kind: "source";
  ref: SourceRef;
  readPath: string;
  metadata: UserMetadata;
  staged: boolean;
}

export interface DiscoveredFailure {
  kind: "failed";
  path: string;
  error: IngestErrorInfo;
}

export type DiscoveryEntry = DiscoveredSource | DiscoveredFailure;

export function inferMimeType(filename: string): string | undefined {
  return inferMimeTypeFromFilename(filename);
}

function makeSourceRef(filePath: string): SourceRef {
  const filename = path.basename(filePath);
  const mimeType = inferMimeType(filename);
  if (mimeType === undefined) return { path: filePath, filename };
  return { path: filePath, filename, mimeType };
}

async function statPath(inputPath: string): Promise<Stats> {
  try {
    return await stat(inputPath);
  } catch (error) {
    throw new InvalidArgumentError(`Cannot access path ${inputPath}: ${errorMessage(error)}`, {
      code: "invalid_argument",
      cause: error,
    });
  }
}

function copyMetadata(metadata: UserMetadata): UserMetadata {
  return { ...metadata };
}

async function walkDirectory(
  directory: string,
  parser: Parser,
  seenKeys: Set<string>,
  refs: SourceRef[],
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    throw new InvalidArgumentError(`Cannot read directory ${directory}: ${errorMessage(error)}`, {
      code: "invalid_argument",
      cause: error,
    });
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkDirectory(fullPath, parser, seenKeys, refs);
      continue;
    }
    if (!entry.isFile()) continue;
    const key = path.resolve(fullPath);
    if (seenKeys.has(key)) continue;
    const ref = makeSourceRef(key);
    if (!parser.supports(ref)) continue;
    seenKeys.add(key);
    refs.push(ref);
  }
}

export async function discoverEntries(
  inputs: IngestInput[],
  parser: Parser,
): Promise<DiscoveryEntry[]> {
  const seenKeys = new Set<string>();
  const entries: DiscoveryEntry[] = [];
  for (const input of inputs) {
    const inputKey = input.staged ? `staged:${input.sourceKey}` : path.resolve(input.readPath);
    if (seenKeys.has(inputKey)) continue;
    seenKeys.add(inputKey);
    const stats = await statPath(input.readPath);
    if (stats.isDirectory()) {
      if (input.staged) {
        throw new InvalidArgumentError(
          `Staged input ${input.sourceKey} must be a regular file, not a directory`,
        );
      }
      const refs: SourceRef[] = [];
      await walkDirectory(input.readPath, parser, seenKeys, refs);
      refs.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      for (const ref of refs) {
        entries.push({
          kind: "source",
          ref,
          readPath: ref.path,
          metadata: copyMetadata(input.metadata),
          staged: false,
        });
      }
      continue;
    }
    if (!stats.isFile()) {
      throw new InvalidArgumentError(`Path is not a regular file or directory: ${input.readPath}`);
    }
    const mimeType = input.mimeType ?? inferMimeType(input.filename);
    const ref: SourceRef = {
      path: input.sourceKey,
      filename: input.filename,
      ...(mimeType === undefined ? {} : { mimeType }),
    };
    if (parser.supports(ref)) {
      entries.push({
        kind: "source",
        ref,
        readPath: input.readPath,
        metadata: copyMetadata(input.metadata),
        staged: input.staged,
      });
    } else {
      entries.push({
        kind: "failed",
        path: input.sourceKey,
        error: {
          stage: "discover",
          code: "unsupported_source",
          message: `Unsupported source: ${ref.filename}`,
          retryable: false,
        },
      });
    }
  }
  return entries;
}
