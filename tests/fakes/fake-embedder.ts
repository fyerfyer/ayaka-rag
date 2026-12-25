import { createHash } from "node:crypto";

export interface FakeEmbedderCall {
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

  async embed(texts: string[], options?: { signal?: AbortSignal }): Promise<number[][]> {
    this.calls.push({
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

  resetCalls(): void {
    this.calls.length = 0;
  }
}
