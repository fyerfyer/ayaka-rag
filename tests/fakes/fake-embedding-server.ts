import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface FakeEmbeddingServerOptions {
  dimension?: number;
  failStatus?: number;
  failCount?: number;
}

export interface FakeEmbeddingRequest {
  path: string;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokensOf(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const tokens: string[] = [];
  let word = "";
  let han = "";
  const flushWord = (): void => {
    if (word.length > 0) {
      tokens.push(word);
      word = "";
    }
  };
  const flushHan = (): void => {
    if (han.length === 1) {
      tokens.push(han);
    } else if (han.length > 1) {
      for (let index = 0; index + 1 < han.length; index += 1) {
        tokens.push(han.slice(index, index + 2));
      }
    }
    han = "";
  };
  for (const char of normalized) {
    if (/\p{Script=Han}/u.test(char)) {
      flushWord();
      han += char;
    } else if (/[\p{L}\p{N}]/u.test(char)) {
      flushHan();
      word += char;
    } else {
      flushWord();
      flushHan();
    }
  }
  flushWord();
  flushHan();
  return tokens;
}

function embedText(text: string, dimension: number): number[] {
  const vector = new Array<number>(dimension).fill(0);
  const tokens = tokensOf(text);
  for (const token of tokens) {
    const digest = createHash("sha256").update(token).digest();
    const bucket = (digest[0] ?? 0) % dimension;
    const sign = ((digest[1] ?? 0) & 1) === 0 ? 1 : -1;
    vector[bucket] = (vector[bucket] ?? 0) + sign;
  }
  let normSquared = 0;
  for (const value of vector) normSquared += value * value;
  if (normSquared === 0) {
    vector[0] = 1;
    return vector;
  }
  const norm = Math.sqrt(normSquared);
  return vector.map((value) => value / norm);
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.end(body);
}

export class FakeEmbeddingServer {
  requests: FakeEmbeddingRequest[] = [];
  private readonly dimension: number;
  private readonly failStatus: number | undefined;
  private readonly failCount: number;
  private failures = 0;
  private server: Server | null = null;
  private url: string | null = null;

  constructor(options: FakeEmbeddingServerOptions = {}) {
    this.dimension = options.dimension ?? 4;
    this.failStatus = options.failStatus;
    this.failCount = options.failCount ?? (options.failStatus === undefined ? 0 : 1);
  }

  async start(): Promise<{ url: string }> {
    if (this.url !== null) return { url: this.url };
    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        if (!response.headersSent) response.statusCode = 500;
        response.end(
          JSON.stringify({
            error: { message: error instanceof Error ? error.message : String(error) },
          }),
        );
      });
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        reject(error);
      };
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("FakeEmbeddingServer failed to bind a TCP port");
    }
    this.url = `http://127.0.0.1:${address.port}`;
    return { url: this.url };
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.url = null;
    if (server === null) return;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsed: unknown = rawBody;
    if (rawBody.length > 0) {
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        // Keep the raw body for request recording.
      }
    }
    const requestPath = request.url ?? "";
    this.requests.push({
      path: requestPath,
      body: parsed,
      headers: { ...request.headers },
    });
    if (request.method !== "POST" || requestPath.split("?")[0] !== "/v1/embeddings") {
      sendJson(response, 404, { error: { message: "not found" } });
      return;
    }
    if (this.failStatus !== undefined && this.failures < this.failCount) {
      this.failures += 1;
      sendJson(response, this.failStatus, {
        error: { message: "fake embedding failure", type: "fake_embedding_error" },
      });
      return;
    }
    const record = isRecord(parsed) ? parsed : null;
    const rawInput = record?.input;
    let inputs: string[];
    if (typeof rawInput === "string") {
      inputs = [rawInput];
    } else if (
      Array.isArray(rawInput) &&
      rawInput.every((item): item is string => typeof item === "string")
    ) {
      inputs = rawInput;
    } else {
      sendJson(response, 400, { error: { message: "input must be a string or string array" } });
      return;
    }
    const model = typeof record?.model === "string" ? record.model : "fake";
    const data = inputs.map((text, index) => ({
      object: "embedding",
      index,
      embedding: embedText(text, this.dimension),
    }));
    sendJson(response, 200, { object: "list", data, model });
  }
}
