import { normalizeEmbeddingText, normalizeSearchText } from "../../text/normalize.js";
import { truncateByUtf16Budget } from "./split.js";

function stripFinalExtension(filename: string): string {
  const dotIndex = filename.lastIndexOf(".");
  if (dotIndex <= 0) return filename;
  return filename.slice(0, dotIndex);
}

function buildBodySurfaceKeys(text: string): Set<string> {
  const keys = new Set<string>();
  for (const line of normalizeEmbeddingText(text).split("\n")) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;
    const lineKey = normalizeSearchText(trimmedLine);
    if (lineKey) keys.add(lineKey);
    for (const segment of trimmedLine.split(/\s+\|\s+/)) {
      const segmentKey = normalizeSearchText(segment);
      if (segmentKey) keys.add(segmentKey);
    }
  }
  return keys;
}

function buildEmbeddingContextParts(
  documentTitle: string | undefined,
  documentFilename: string | undefined,
  documentSourcePath: string | undefined,
  sectionPath: readonly string[],
  text: string,
): string[] {
  const parts: string[] = [];
  const seen = new Set<string>();
  const bodyKeys = buildBodySurfaceKeys(text);
  const push = (value: string | undefined): void => {
    const trimmed = value?.trim() ?? "";
    if (!trimmed) return;
    const searchKey = normalizeSearchText(trimmed);
    if (!searchKey || seen.has(searchKey) || bodyKeys.has(searchKey)) return;
    seen.add(searchKey);
    parts.push(trimmed);
  };
  push(documentTitle);
  if (documentFilename !== undefined && documentFilename.trim().length > 0) {
    push(stripFinalExtension(documentFilename.trim()));
  }
  push(documentSourcePath);
  for (const section of sectionPath) push(section);
  return parts;
}

export function makeEmbeddingText(
  documentTitle: string | undefined,
  documentFilename: string | undefined,
  documentSourcePath: string | undefined,
  sectionPath: readonly string[],
  text: string,
  maxEmbeddingChars: number,
): string {
  const context = buildEmbeddingContextParts(
    documentTitle,
    documentFilename,
    documentSourcePath,
    sectionPath,
    text,
  ).join(" | ");
  const fullEmbeddingText = context ? `${context}\n${text}` : text;
  return truncateByUtf16Budget(normalizeEmbeddingText(fullEmbeddingText), maxEmbeddingChars);
}
