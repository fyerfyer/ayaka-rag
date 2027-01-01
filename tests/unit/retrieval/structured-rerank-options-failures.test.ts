import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InvalidArgumentError, RerankError } from "../../../src/errors.js";
import { FakeRerankServer } from "../../fakes/fake-rerank-server.js";
import {
  createStructuredRetrievalHarness,
  makeChunk,
  makeDocument,
} from "./structured-rerank-helpers.js";

const harness = createStructuredRetrievalHarness();
const { commitDoc, makePipeline, makeRerankClient } = harness;

describe("structured retrieval, rerank, neighbor context, and tracing", () => {
  beforeEach(() => {
    harness.setup();
  });

  afterEach(() => harness.cleanup());

  it("respects rerank resolution flags and validates options", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankflags001");
      await commitDoc(document, [makeChunk(document.id, 0, "alpha chunk")]);
      const client = makeRerankClient(url);

      const unconfigured = makePipeline();
      await expect(unconfigured.search("alpha", { rerank: true })).rejects.toMatchObject({
        name: "InvalidArgumentError",
        code: "rerank_not_configured",
      });
      expect(server.requests).toHaveLength(0);

      const disabledByConfig = makePipeline({ rerankClient: client, rerankEnabled: false });
      await expect(disabledByConfig.search("alpha", { rerank: true })).rejects.toMatchObject({
        name: "InvalidArgumentError",
        code: "rerank_disabled",
      });
      const skippedEvents: Array<Record<string, unknown>> = [];
      const disabledResult = await disabledByConfig.search("alpha", {
        onTrace: (event) => {
          skippedEvents.push({ ...event });
        },
      });
      expect(disabledResult.hits).toHaveLength(1);
      expect(server.requests).toHaveLength(0);
      expect(skippedEvents.find((event) => event.stage === "rerank")).toMatchObject({
        status: "skipped",
        code: "disabled",
      });

      const enabled = makePipeline({ rerankClient: client, rerankEnabled: true });
      const perSearchDisabledEvents: Array<Record<string, unknown>> = [];
      const perSearchDisabled = await enabled.search("alpha", {
        rerank: false,
        onTrace: (event) => {
          perSearchDisabledEvents.push({ ...event });
        },
      });
      expect(perSearchDisabled.hits[0]?.scores?.rerank).toBeUndefined();
      expect(server.requests).toHaveLength(0);
      expect(perSearchDisabledEvents.find((event) => event.stage === "rerank")).toMatchObject({
        status: "skipped",
        code: "disabled",
      });

      for (const invalid of [
        { rerank: "yes" as unknown as boolean },
        { rerank: null as unknown as boolean },
        { onTrace: "nope" as unknown as () => void },
        { onTrace: null as unknown as () => void },
      ]) {
        await expect(enabled.search("alpha", invalid)).rejects.toBeInstanceOf(InvalidArgumentError);
      }
      expect(server.requests).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  it("skips rerank when candidates are empty and traces the skip", async () => {
    const server = new FakeRerankServer();
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankempty001");
      await commitDoc(document, [makeChunk(document.id, 0, "alpha chunk")]);
      const client = makeRerankClient(url);
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });
      const events: Array<Record<string, unknown>> = [];
      const result = await pipeline.search("alpha", {
        filters: { documentIds: ["doc-missing"] },
        onTrace: (event) => {
          events.push({ ...event });
        },
      });
      expect(result.hits).toEqual([]);
      expect(result.context).toEqual([]);
      expect(server.requests).toHaveLength(0);
      expect(events.find((event) => event.stage === "rerank")).toMatchObject({
        status: "skipped",
        code: "no_candidates",
      });
      expect(events.find((event) => event.stage === "embed")?.status).toBe("skipped");
    } finally {
      await server.close();
    }
  });

  it("fails fast with RerankError after bounded retries and emits an error trace before throwing", async () => {
    const server = new FakeRerankServer({
      handler: () => ({ status: 503, json: { error: "upstream unavailable" } }),
    });
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankfail0001");
      await commitDoc(document, [makeChunk(document.id, 0, "alpha chunk")]);
      const client = makeRerankClient(url);
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });
      const events: Array<Record<string, unknown>> = [];
      let caught: unknown;
      try {
        await pipeline.search("alpha", {
          onTrace: (event) => {
            events.push({ ...event });
          },
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(RerankError);
      const rerankError = caught as RerankError;
      expect(rerankError.code).toBe("http_error");
      expect(rerankError.retryable).toBe(true);
      expect(rerankError.status).toBe(503);
      expect(rerankError.attempts).toBe(3);
      expect(server.requests).toHaveLength(3);
      const errorEvent = events.find((event) => event.stage === "rerank");
      expect(errorEvent).toMatchObject({
        stage: "rerank",
        status: "error",
        code: "http_error",
        retries: 2,
      });
    } finally {
      await server.close();
    }
  });

  it("does not retry invalid rerank responses and throws RerankError", async () => {
    const server = new FakeRerankServer({
      handler: () => ({
        status: 200,
        json: [
          { index: 0, score: 0.5 },
          { index: 0, score: 0.6 },
        ],
      }),
    });
    const { url } = await server.start();
    try {
      const document = makeDocument("doc-rerankinvalid1");
      await commitDoc(document, [
        makeChunk(document.id, 0, "alpha one"),
        makeChunk(document.id, 1, "alpha two"),
      ]);
      const client = makeRerankClient(url);
      const pipeline = makePipeline({ rerankClient: client, rerankEnabled: true });
      const events: Array<Record<string, unknown>> = [];
      const error = await pipeline
        .search("alpha", {
          onTrace: (event) => {
            events.push({ ...event });
          },
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RerankError);
      expect((error as RerankError).code).toBe("invalid_response");
      expect((error as RerankError).retryable).toBe(false);
      expect((error as RerankError).attempts).toBe(1);
      expect(server.requests).toHaveLength(1);
      expect(events.find((event) => event.stage === "rerank")).toMatchObject({
        status: "error",
        code: "invalid_response",
        retries: 0,
      });
    } finally {
      await server.close();
    }
  });

  it("isolates onTrace callback exceptions and logs a sanitized single-line warning", async () => {
    const document = makeDocument("doc-tracecallback01", "Secret Doc Title");
    await commitDoc(document, [makeChunk(document.id, 0, "alpha body text")]);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const pipeline = makePipeline();
    const result = await pipeline.search("alpha", {
      onTrace: () => {
        throw new Error("callback boom");
      },
    });
    expect(result.hits).toHaveLength(1);
    expect(stderrSpy).toHaveBeenCalled();
    const logged = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
    expect(logged).toContain("[ayaka-rag retrieval]");
    expect(logged).toContain("callback boom");
    expect(logged).not.toContain("Secret Doc Title");
    expect(logged).not.toContain("alpha");
    for (const line of logged.trim().split("\n")) {
      expect(line.length).toBeLessThanOrEqual(500);
    }
  });

  it("isolates rejected async onTrace callbacks without unhandled rejections", async () => {
    const document = makeDocument("doc-traceasync001", "Secret Doc Title");
    await commitDoc(document, [makeChunk(document.id, 0, "alpha body text")]);
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const pipeline = makePipeline();
      const result = await pipeline.search("alpha", {
        onTrace: async () => {
          throw new Error("async callback boom");
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(result.hits).toHaveLength(1);
      expect(unhandled).toEqual([]);
      const logged = stderrSpy.mock.calls.map((call) => String(call[0])).join("");
      expect(logged).toContain("[ayaka-rag retrieval]");
      expect(logged).toContain("async callback boom");
      for (const line of logged.trim().split("\n")) {
        expect(line.length).toBeLessThanOrEqual(500);
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
