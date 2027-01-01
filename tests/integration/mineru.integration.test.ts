import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeDocumentId, sha256Hex } from "../../src/domain/ids.js";
import { MinerUAdapter } from "../../src/ingestion/parsers/mineru/index.js";

const enabled = process.env.AYAKA_INTEGRATION === "1";
const baseUrl = process.env.AYAKA_MINERU_URL ?? "http://127.0.0.1:8003";
const fixturePath = path.resolve(import.meta.dirname, "../fixtures/mineru/tiny.pdf");

describe.skipIf(!enabled)("MinerU integration", () => {
  it("parses the tiny PDF fixture through the configured service", async (context) => {
    if (!existsSync(fixturePath)) {
      context.skip();
      return;
    }
    const health = await fetch(`${baseUrl}/v1/health`).catch(() => null);
    if (!health?.ok) {
      context.skip();
      return;
    }
    const bytes = new Uint8Array(await readFile(fixturePath));
    const sourceHash = sha256Hex(bytes);
    const adapter = new MinerUAdapter({
      baseUrl,
      tier: "standard",
      ocrMode: "auto",
      pageRange: "",
      outputFormats: ["markdown", "structured_content", "middle_json"],
      pollIntervalMs: 500,
      timeoutMs: 120_000,
      requestTimeoutMs: 30_000,
      version: "auto",
    });
    try {
      const result = await adapter.parse({
        path: fixturePath,
        filename: "tiny.pdf",
        documentId: makeDocumentId(sourceHash),
        sourceHash,
        bytes,
        mimeType: "application/pdf",
      });
      expect(result.pages.length).toBeGreaterThan(0);
      expect(result.blocks.length).toBeGreaterThan(0);
      expect(result.parserVersion.length).toBeGreaterThan(0);
    } finally {
      await adapter.close();
    }
  });
});
