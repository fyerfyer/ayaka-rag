import path from "node:path";
import type { UserMetadata } from "../contracts/documents.js";
import { InvalidArgumentError } from "../errors.js";
import { validateUserMetadata } from "../metadata.js";

export interface IngestInput {
  /** Logical Document.sourcePath: resolved absolute path or `memory:<filename>`. */
  sourceKey: string;
  /** Actual path the engine reads bytes from (same as sourceKey or a staged file). */
  readPath: string;
  filename: string;
  mimeType?: string;
  metadata: UserMetadata;
  staged: boolean;
}

export type ParsedSubmitInput =
  | { kind: "path"; path: string; metadata: UserMetadata }
  | {
      kind: "data";
      data: Uint8Array;
      filename: string;
      mimeType?: string;
      metadata: UserMetadata;
    };

const SUBMIT_PATH_KEYS = new Set(["path", "metadata"]);
const SUBMIT_DATA_KEYS = new Set(["data", "filename", "mimeType", "metadata"]);
const INGEST_INPUT_KEYS = new Set([
  "sourceKey",
  "readPath",
  "filename",
  "mimeType",
  "metadata",
  "staged",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertKnownKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new InvalidArgumentError(`${label} contains unknown field ${key}`);
    }
  }
}

function assertNonEmptyTrimmedString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidArgumentError(`${label} must be a non-empty string`);
  }
  return value;
}

export function validateInputFilename(value: unknown, label = "filename"): string {
  const filename = assertNonEmptyTrimmedString(value, label);
  if (filename === "." || filename === "..") {
    throw new InvalidArgumentError(`${label} must be a safe basename`);
  }
  if (filename.includes("/") || filename.includes("\\")) {
    throw new InvalidArgumentError(`${label} must not contain path separators`);
  }
  for (const char of filename) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) {
      throw new InvalidArgumentError(`${label} must not contain control characters`);
    }
  }
  return filename;
}

function validateOptionalMimeType(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InvalidArgumentError(`${label} must be a non-empty string`);
  }
  return value;
}

function validateSubmitMetadata(value: unknown, label: string): UserMetadata {
  if (value === undefined) return {};
  return validateUserMetadata(value, { allowEmpty: true, label });
}

/**
 * Validates public submitDocuments() inputs (mixed strings, path objects, and
 * in-memory bytes objects) and resolves path inputs to absolute paths.
 */
export function validateSubmitInputs(input: unknown): ParsedSubmitInput[] {
  const items: unknown[] = Array.isArray(input) ? input : [input];
  const parsed: ParsedSubmitInput[] = [];
  const memorySourceKeys = new Set<string>();
  for (const item of items) {
    if (typeof item === "string") {
      if (item.trim().length === 0) {
        throw new InvalidArgumentError("document paths must contain non-empty strings");
      }
      parsed.push({ kind: "path", path: path.resolve(item), metadata: {} });
      continue;
    }
    if (!isPlainObject(item)) {
      throw new InvalidArgumentError(
        "document inputs must be strings, path/data objects, or an array of them",
      );
    }
    const hasPath = Object.hasOwn(item, "path");
    const hasData = Object.hasOwn(item, "data");
    if (hasPath && hasData) {
      throw new InvalidArgumentError("document input must specify either path or data, not both");
    }
    if (hasPath) {
      assertKnownKeys(item, SUBMIT_PATH_KEYS, "path document input");
      const rawPath = assertNonEmptyTrimmedString(item.path, "path");
      parsed.push({
        kind: "path",
        path: path.resolve(rawPath),
        metadata: validateSubmitMetadata(item.metadata, "metadata"),
      });
      continue;
    }
    if (hasData) {
      assertKnownKeys(item, SUBMIT_DATA_KEYS, "data document input");
      if (!(item.data instanceof Uint8Array)) {
        throw new InvalidArgumentError("data must be a Uint8Array");
      }
      const filename = validateInputFilename(item.filename, "filename");
      const sourceKey = `memory:${filename}`;
      if (memorySourceKeys.has(sourceKey)) {
        throw new InvalidArgumentError(
          `duplicate in-memory document input for source ${sourceKey}; use distinct filenames`,
        );
      }
      memorySourceKeys.add(sourceKey);
      const mimeType = validateOptionalMimeType(item.mimeType, "mimeType");
      parsed.push({
        kind: "data",
        data: item.data,
        filename,
        ...(mimeType === undefined ? {} : { mimeType }),
        metadata: validateSubmitMetadata(item.metadata, "metadata"),
      });
      continue;
    }
    throw new InvalidArgumentError("document input object must specify path or data");
  }
  return parsed;
}

export function validateIngestInputs(input: unknown): IngestInput[] {
  if (!Array.isArray(input)) {
    throw new InvalidArgumentError("ingest inputs must be an array");
  }
  const result: IngestInput[] = [];
  for (let index = 0; index < input.length; index += 1) {
    const raw: unknown = input[index];
    const label = `inputs[${index}]`;
    if (!isPlainObject(raw)) {
      throw new InvalidArgumentError(`${label} must be an object`);
    }
    assertKnownKeys(raw, INGEST_INPUT_KEYS, label);
    const sourceKey = assertNonEmptyTrimmedString(raw.sourceKey, `${label}.sourceKey`);
    const readPath = assertNonEmptyTrimmedString(raw.readPath, `${label}.readPath`);
    const filename = validateInputFilename(raw.filename, `${label}.filename`);
    const mimeType = validateOptionalMimeType(raw.mimeType, `${label}.mimeType`);
    if (!Object.hasOwn(raw, "metadata")) {
      throw new InvalidArgumentError(`${label}.metadata is required`);
    }
    const metadata = validateUserMetadata(raw.metadata, {
      allowEmpty: true,
      label: `${label}.metadata`,
    });
    if (typeof raw.staged !== "boolean") {
      throw new InvalidArgumentError(`${label}.staged must be a boolean`);
    }
    result.push({
      sourceKey,
      readPath,
      filename,
      ...(mimeType === undefined ? {} : { mimeType }),
      metadata,
      staged: raw.staged,
    });
  }
  return result;
}
