import { createHash } from "node:crypto";
import { EmbeddingError } from "../../src/errors.js";

export type FakeEmbedderCallKind = "embed" | "query" | "document";

export interface FakeEmbedderCall {
  kind: FakeEmbedderCallKind;
  texts: string[];
  options?: { signal?: AbortSignal };
}

export interface FakeEmbedderOptions {
  dimension?: number;
  error?: Error | null;
  delayMs?: number;
  response?: (
    texts: string[],
    options?: { signal?: AbortSignal },
  ) => Promise<number[][]> | number[][];
}

function deterministicVector(text: string, dimension: number): number[] {
  const digest = createHash("sha256").update(text).digest();
  const vector: number[] = [];
  for (let index = 0; index < dimension; index += 1) {
    vector.push((digest[index % digest.length] ?? 0) / 255);
  }
  return vector;
}

export class FakeEmbedder {
  dimension: number;
  error: Error | null;
  delayMs: number;
  response:
    | ((texts: string[], options?: { signal?: AbortSignal }) => Promise<number[][]> | number[][])
    | null;

  readonly calls: FakeEmbedderCall[] = [];

  constructor(options: FakeEmbedderOptions = {}) {
    this.dimension = options.dimension ?? 4;
    this.error = options.error ?? null;
    this.delayMs = options.delayMs ?? 0;
    this.response = options.response ?? null;
  }

  async embedQuery(text: string, options?: { signal?: AbortSignal }): Promise<number[]> {
    const vectors = await this.record("query", [text], options);
    if (vectors.length !== 1) {
      throw new EmbeddingError(
        `FakeEmbedder.embedQuery expected exactly one vector, received ${vectors.length}`,
        { code: "invalid_response", retryable: false },
      );
    }
    const vector = vectors[0];
    if (vector === undefined) {
      throw new EmbeddingError("FakeEmbedder.embedQuery returned no vector", {
        code: "invalid_response",
        retryable: false,
      });
    }
    return vector;
  }

  async embedDocuments(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]> {
    return await this.record("document", texts, options);
  }

  async embed(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]> {
    return await this.record("embed", texts, options);
  }

  resetCalls(): void {
    this.calls.length = 0;
  }

  private async record(
    kind: FakeEmbedderCallKind,
    texts: string[],
    options?: { signal?: AbortSignal },
  ): Promise<number[][]> {
    this.calls.push({
      kind,
      texts: [...texts],
      ...(options === undefined ? {} : { options }),
    });
    if (this.delayMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, this.delayMs);
      });
    }
    if (this.error !== null) throw this.error;
    if (this.response !== null) {
      return await this.response(texts, options);
    }
    return texts.map((text) => deterministicVector(text, this.dimension));
  }
}
