import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export interface FakeRerankRequest {
  path: string;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
}

export interface FakeRerankResponse {
  status?: number;
  json?: unknown;
  text?: string;
  delayMs?: number;
}

export type FakeRerankHandler = (
  body: unknown,
  request: FakeRerankRequest,
  callIndex: number,
) => FakeRerankResponse | Promise<FakeRerankResponse>;

export interface FakeRerankServerOptions {
  scoreForText?: (text: string, index: number, query: string) => number;
  delayMs?: number;
  handler?: FakeRerankHandler;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJson(response: ServerResponse, status: number, payload: unknown, text?: string): void {
  if (response.destroyed || response.writableEnded) return;
  const body = text ?? JSON.stringify(payload);
  response.statusCode = status;
  response.setHeader("Content-Type", "application/json");
  response.setHeader("Content-Length", Buffer.byteLength(body));
  response.end(body);
}

export class FakeRerankServer {
  requests: FakeRerankRequest[] = [];
  handler: FakeRerankHandler | null = null;
  delayMs: number;
  scoreForText: (text: string, index: number, query: string) => number;
  private server: Server | null = null;
  private url: string | null = null;

  constructor(options: FakeRerankServerOptions = {}) {
    this.delayMs = options.delayMs ?? 0;
    this.handler = options.handler ?? null;
    this.scoreForText = options.scoreForText ?? ((_text, index) => 1 / (index + 1));
  }

  async start(): Promise<{ url: string }> {
    if (this.url !== null) return { url: this.url };
    const server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        sendJson(response, 500, {
          error: { message: error instanceof Error ? error.message : String(error) },
        });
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
      throw new Error("FakeRerankServer failed to bind a TCP port");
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
        // Keep raw body for inspection.
      }
    }
    const record: FakeRerankRequest = {
      path: request.url ?? "",
      body: parsed,
      headers: { ...request.headers },
    };
    const callIndex = this.requests.length;
    this.requests.push(record);
    const handlerResult =
      this.handler !== null
        ? await this.handler(parsed, record, callIndex)
        : await this.defaultResponse(parsed);
    const delayMs = handlerResult.delayMs ?? this.delayMs;
    if (delayMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, delayMs);
      });
    }
    if (handlerResult.text !== undefined) {
      sendJson(response, handlerResult.status ?? 200, undefined, handlerResult.text);
      return;
    }
    sendJson(response, handlerResult.status ?? 200, handlerResult.json ?? []);
  }

  private async defaultResponse(body: unknown): Promise<FakeRerankResponse> {
    const record = isRecord(body) ? body : {};
    const query = typeof record.query === "string" ? record.query : "";
    const texts = Array.isArray(record.texts)
      ? record.texts.filter((item): item is string => typeof item === "string")
      : [];
    return {
      status: 200,
      json: texts.map((text, index) => ({
        index,
        score: this.scoreForText(text, index, query),
      })),
    };
  }
}
