import type { Dirent, Stats } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { InvalidArgumentError } from "../errors.js";
import { errorMessage } from "../logging.js";
import type { IngestErrorInfo } from "../models.js";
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

interface DiscoveredSource {
  kind: "source";
  ref: SourceRef;
}

interface DiscoveredFailure {
  kind: "failed";
  path: string;
  error: IngestErrorInfo;
}

type DiscoveryEntry = DiscoveredSource | DiscoveredFailure;

function extensionOf(filename: string): string | undefined {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) return undefined;
  return filename.slice(dot + 1).toLowerCase();
}

function makeSourceRef(filePath: string): SourceRef {
  const filename = path.basename(filePath);
  const extension = extensionOf(filename);
  const mimeType = extension === undefined ? undefined : MIME_TYPES[extension];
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
    const ref = makeSourceRef(fullPath);
    if (!parser.supports(ref)) continue;
    seenKeys.add(key);
    refs.push(ref);
  }
}

export async function discoverEntries(
  rawPaths: string[],
  parser: Parser,
): Promise<DiscoveryEntry[]> {
  const seenKeys = new Set<string>();
  const entries: DiscoveryEntry[] = [];
  for (const inputPath of rawPaths) {
    const key = path.resolve(inputPath);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    const stats = await statPath(inputPath);
    if (stats.isDirectory()) {
      const refs: SourceRef[] = [];
      await walkDirectory(inputPath, parser, seenKeys, refs);
      refs.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
      for (const ref of refs) entries.push({ kind: "source", ref });
      continue;
    }
    if (!stats.isFile()) {
      throw new InvalidArgumentError(`Path is not a regular file or directory: ${inputPath}`);
    }
    const ref = makeSourceRef(inputPath);
    if (parser.supports(ref)) {
      entries.push({ kind: "source", ref });
    } else {
      entries.push({
        kind: "failed",
        path: inputPath,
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
