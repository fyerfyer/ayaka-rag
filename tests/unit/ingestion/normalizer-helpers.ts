import { readFileSync } from "node:fs";
import type { NormalizeParsedInput } from "../../../src/ingestion/normalizer/index.js";

export const fixtureUrl = (name: string) => new URL(`../../fixtures/${name}`, import.meta.url);

export const structuredContent = JSON.parse(
  readFileSync(fixtureUrl("mineru-structured-content.json"), "utf8"),
) as Record<string, unknown>;
export const tableHtml = readFileSync(fixtureUrl("table-html.html"), "utf8");
export const tableMarkdown = readFileSync(fixtureUrl("table-markdown.md"), "utf8");

export const documentId = "doc-0123456789abcdef";

export function baseInput(
  payload: Record<string, unknown>,
  extra: Partial<NormalizeParsedInput> = {},
): NormalizeParsedInput {
  return {
    payload,
    documentId,
    sourcePath: "/tmp/sample.pdf",
    sourceHash: "a".repeat(64),
    filename: "sample.pdf",
    ...extra,
  };
}

export function tableBlockText(payload: Record<string, unknown>): string {
  const pages = payload.pages as Array<{ blocks: Array<Record<string, unknown>> }>;
  const tableBlock = pages[0]?.blocks.find((block) => block.type === "table");
  return typeof tableBlock?.content === "string" ? tableBlock.content : "";
}
