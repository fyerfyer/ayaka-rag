import { InvalidArgumentError } from "../errors.js";

/**
 * Validates a path input shared by the ingestion engine and the queue submit path.
 * Keeps the original path validation rules and error messages.
 */
export function validateInputPaths(input: unknown): string[] {
  let raw: unknown = input;
  if (typeof input === "string") raw = [input];
  if (!Array.isArray(raw)) {
    throw new InvalidArgumentError("paths must be a string or an array of strings");
  }
  const paths: string[] = [];
  for (const item of raw as unknown[]) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new InvalidArgumentError("paths must contain non-empty strings");
    }
    paths.push(item);
  }
  return paths;
}
