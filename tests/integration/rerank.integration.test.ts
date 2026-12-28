import { describe, expect, it } from "vitest";
import { RerankClient } from "../../src/retrieval/rerank.js";

const enabled = process.env.AYAKA_INTEGRATION === "1";
const endpoint = process.env.AYAKA_RERANK_ENDPOINT;

describe.skipIf(!enabled || !endpoint)("rerank integration", () => {
  it("ranks relevant text above an unrelated passage from the configured TEI-style endpoint", async () => {
    if (endpoint === undefined) return;
    const client = new RerankClient({
      endpoint,
      timeoutMs: 20_000,
      maxCandidates: 30,
      maxTextChars: 4_000,
    });
    try {
      const result = await client.rerank("what is the refund policy?", [
        "Refunds are available within 30 days.",
        "The weather is sunny today.",
      ]);
      expect(result.attempts).toBeGreaterThanOrEqual(1);
      expect(result.hits).toHaveLength(2);
      expect(result.hits[0]?.index).toBe(0);
      expect(result.hits.every((hit) => Number.isFinite(hit.score))).toBe(true);
    } finally {
      await client.close();
    }
  });
});
