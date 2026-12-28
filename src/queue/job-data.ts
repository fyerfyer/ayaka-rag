import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { InvalidArgumentError } from "../errors.js";
import { type IngestInput, validateIngestInputs } from "../ingestion/inputs.js";
import { validateInputPaths } from "../ingestion/paths.js";
import { INGEST_JOB_VERSION } from "./constants.js";

interface IngestJobData {
  version: typeof INGEST_JOB_VERSION;
  force: boolean;
  entries: IngestInput[];
}

const IngestJobEntrySchema = z
  .object({
    sourceKey: z.string().min(1),
    readPath: z.string().min(1),
    filename: z.string().min(1),
    mimeType: z.string().min(1).optional(),
    metadata: z.unknown(),
    staged: z.boolean(),
  })
  .strict();

const IngestJobDataV2Schema = z
  .object({
    version: z.literal(INGEST_JOB_VERSION),
    force: z.boolean(),
    entries: z.array(IngestJobEntrySchema),
  })
  .strict();

const IngestJobDataV1Schema = z
  .object({
    version: z.literal(1),
    paths: z.array(z.string().min(1)),
    force: z.boolean(),
  })
  .strict();

interface SubmitOptions {
  force: boolean;
}

export function autoJobId(): string {
  return `job-${randomUUID()}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertKnownKeys(record: Record<string, unknown>, allowed: string[], label: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new InvalidArgumentError(`${label} contains unknown option ${key}`);
    }
  }
}

export function validateSubmitPaths(input: unknown): string[] {
  const paths = validateInputPaths(input);
  return paths.map((item) => path.resolve(item));
}

export function validateSubmitOptions(input: unknown): SubmitOptions {
  if (input === undefined) return { force: false };
  if (!isPlainObject(input)) {
    throw new InvalidArgumentError("submit options must be an object");
  }
  assertKnownKeys(input, ["force"], "submit options");
  if (input.force !== undefined && typeof input.force !== "boolean") {
    throw new InvalidArgumentError("force must be a boolean");
  }
  return { force: input.force === true };
}

export function validateWaitOptions<T extends { onProgress?: unknown }>(
  input: unknown,
): {
  timeoutMs?: number;
  onProgress?: T["onProgress"];
} {
  if (input === undefined) return {};
  if (!isPlainObject(input)) {
    throw new InvalidArgumentError("wait options must be an object");
  }
  assertKnownKeys(input, ["timeoutMs", "onProgress"], "wait options");
  const result: { timeoutMs?: number; onProgress?: T["onProgress"] } = {};
  if (input.timeoutMs !== undefined) {
    if (
      typeof input.timeoutMs !== "number" ||
      !Number.isInteger(input.timeoutMs) ||
      input.timeoutMs < 1
    ) {
      throw new InvalidArgumentError("timeoutMs must be a positive integer");
    }
    result.timeoutMs = input.timeoutMs;
  }
  if (input.onProgress !== undefined) {
    if (typeof input.onProgress !== "function") {
      throw new InvalidArgumentError("onProgress must be a function");
    }
    result.onProgress = input.onProgress as T["onProgress"];
  }
  return result;
}

export function buildIngestJobData(entries: IngestInput[], force: boolean): IngestJobData {
  const validated = validateIngestInputs(entries);
  return { version: INGEST_JOB_VERSION, force, entries: validated };
}

function zodErrorMessage(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${field}: ${issue.message}`;
    })
    .join("; ");
}

export function parseIngestJobData(
  raw: unknown,
): { success: true; data: IngestJobData } | { success: false; message: string } {
  if (
    typeof raw === "object" &&
    raw !== null &&
    !Array.isArray(raw) &&
    (raw as { version?: unknown }).version === 1
  ) {
    const parsedV1 = IngestJobDataV1Schema.safeParse(raw);
    if (!parsedV1.success) return { success: false, message: zodErrorMessage(parsedV1.error) };
    const entries: IngestInput[] = parsedV1.data.paths.map((rawPath) => ({
      sourceKey: rawPath,
      readPath: rawPath,
      filename: path.basename(rawPath) || "root",
      metadata: {},
      staged: false,
    }));
    return {
      success: true,
      data: { version: INGEST_JOB_VERSION, force: parsedV1.data.force, entries },
    };
  }
  const parsed = IngestJobDataV2Schema.safeParse(raw);
  if (!parsed.success) return { success: false, message: zodErrorMessage(parsed.error) };
  try {
    const entries = validateIngestInputs(parsed.data.entries);
    return {
      success: true,
      data: { version: INGEST_JOB_VERSION, force: parsed.data.force, entries },
    };
  } catch (error) {
    return {
      success: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
