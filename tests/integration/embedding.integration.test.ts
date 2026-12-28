import { describe, expect, it } from "vitest";
import { EmbeddingClient } from "../../src/indexing/embeddings.js";

const enabled = process.env.AYAKA_INTEGRATION === "1";
const endpoint =
  process.env.AYAKA_EMBEDDING_ENDPOINT ??
  `${(process.env.AYAKA_EMBEDDING_URL ?? "http://127.0.0.1:8081").replace(/\/+$/, "")}/v1/embeddings`;

describe.skipIf(!enabled)("embedding integration", () => {
  it("returns finite vectors from the configured OpenAI-compatible endpoint", async () => {
    const client = new EmbeddingClient({
      endpoint,
      model: process.env.AYAKA_EMBEDDING_MODEL ?? "bge-m3",
      batchSize: 8,
      timeoutMs: 20_000,
      normalize: true,
      maxInputChars: 12_000,
      queryPrefix: "",
      documentPrefix: "",
    });
    try {
      const vectors = await client.embed(["ayaka integration probe"]);
      expect(vectors).toHaveLength(1);
      const vector = vectors[0];
      expect(vector).toBeDefined();
      expect(vector?.length ?? 0).toBeGreaterThan(0);
      expect((vector ?? []).every((value) => Number.isFinite(value))).toBe(true);
    } finally {
      await client.close();
    }
  });
});
