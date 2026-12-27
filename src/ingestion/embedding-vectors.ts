import { EmbeddingError } from "../errors.js";

export function validateEmbeddingVectors(
  raw: unknown,
  expectedCount: number,
  expectedDimension: number | null,
): number[][] {
  if (!Array.isArray(raw) || raw.length !== expectedCount) {
    const received = Array.isArray(raw) ? raw.length : "a non-array value";
    throw new EmbeddingError(`Embedder returned ${received} vectors for ${expectedCount} chunks`, {
      code: "invalid_response",
      retryable: false,
    });
  }
  const vectors: number[][] = [];
  let batchDimension: number | null = expectedDimension;
  for (const row of raw as unknown[]) {
    if (!Array.isArray(row) || row.length === 0) {
      throw new EmbeddingError("Embedder returned an empty or non-array vector", {
        code: "invalid_response",
        retryable: false,
      });
    }
    const vector: number[] = [];
    for (const value of row as unknown[]) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new EmbeddingError("Embedder returned a non-finite or non-numeric vector value", {
          code: "invalid_response",
          retryable: false,
        });
      }
      vector.push(value);
    }
    if (batchDimension === null) {
      batchDimension = vector.length;
    } else if (vector.length !== batchDimension) {
      throw new EmbeddingError(
        `Embedder returned vectors with inconsistent dimensions: expected ${batchDimension}, received ${vector.length}`,
        { code: "dimension_mismatch", retryable: false },
      );
    }
    vectors.push(vector);
  }
  if (batchDimension === null || batchDimension <= 0) {
    throw new EmbeddingError("Embedder returned no usable vector dimension", {
      code: "invalid_response",
      retryable: false,
    });
  }
  return vectors;
}
