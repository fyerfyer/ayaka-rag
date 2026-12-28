import type { Dirent, Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { InvalidArgumentError } from "../errors.js";
import { errorMessage } from "../logging.js";
import type { IngestErrorInfo, UserMetadata } from "../models.js";
import type { IngestInput } from "./inputs.js";
import type { Parser, SourceRef } from "./parsers/types.js";

const MIME_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  rtf: "application/rtf",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  ofd: "application/ofd",
  html: "text/html",
  htm: "text/html",
  mhtml: "multipart/related",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  bmp: "image/bmp",
};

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

function extensionOf(filename: string): string | undefined {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return undefined;
  return filename.slice(dot + 1).toLowerCase();
}

export function inferMimeType(filename: string): string | undefined {
  const extension = extensionOf(filename);
  return extension === undefined ? undefined : MIME_TYPES[extension];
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
