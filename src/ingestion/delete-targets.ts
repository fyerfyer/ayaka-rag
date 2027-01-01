import path from "node:path";
import { InvalidArgumentError } from "../errors.js";

export function validateDeleteDocumentsTargets(input: unknown): {
  documentIds: string[];
  paths: string[];
} {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new InvalidArgumentError("deleteDocuments targets must be an object");
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "documentIds" && key !== "paths") {
      throw new InvalidArgumentError(`Unknown deleteDocuments target field: ${key}`);
    }
  }
  const parseTargets = (key: "documentIds" | "paths", resolvePaths: boolean): string[] => {
    const raw = record[key];
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new InvalidArgumentError(`targets.${key} must be an array of non-empty strings`);
    }
    const result: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new InvalidArgumentError(`targets.${key} must contain non-empty strings`);
      }
      result.push(resolvePaths ? path.resolve(item) : item);
    }
    return result;
  };
  const documentIds = parseTargets("documentIds", false);
  const paths = parseTargets("paths", true);
  if (documentIds.length === 0 && paths.length === 0) {
    throw new InvalidArgumentError(
      "deleteDocuments requires at least one non-empty documentIds or paths array",
    );
  }
  return { documentIds, paths };
}
