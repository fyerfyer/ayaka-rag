import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ParseResult } from "../../../src/adapters.js";
import { sha256Hex } from "../../../src/domain/ids.js";
import type { IngestEvent } from "../../../src/domain/ingest.js";
import {
  IngestCancelledError,
  IngestLockedError,
  InvalidArgumentError,
  ParserError,
} from "../../../src/errors.js";
import type { EvidenceStore } from "../../../src/storage/evidence/index.js";
import type { FakeEmbedder } from "../../fakes/fake-embedder.js";
import type { FakeParser } from "../../fakes/fake-parser.js";
import { FakeVectorStore } from "../../fakes/fake-vector-store.js";
import {
  createIngestionEngineHarness,
  makeTextBlock,
  textResult,
} from "./ingestion-engine-helpers.js";

const harness = createIngestionEngineHarness();
const { makeEngine, writeInput } = harness;

let store: EvidenceStore;
let parser: FakeParser;
let vectorStore: FakeVectorStore;
let embedder: FakeEmbedder;

describe("IngestionEngine", () => {
  beforeEach(() => {
    const ctx = harness.setup();
    store = ctx.store;
    parser = ctx.parser;
    vectorStore = ctx.vectorStore;
    embedder = ctx.embedder;
  });

  afterEach(() => harness.cleanup());

  it("streams embed and upsert batches with interleaved timeline and progress events", async () => {
    const file = writeInput("seventeen.pdf", "seventeen-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) =>
          Array.from({ length: 17 }, (_, index) =>
            makeTextBlock(documentId, 1, index, `batch text ${index}`, [`S${index}`]),
          ),
      });
    const timeline: string[] = [];
    const baseStore = new FakeVectorStore();
    class TimelineStore extends FakeVectorStore {
      override async ensureCollection(spec: Parameters<FakeVectorStore["ensureCollection"]>[0]) {
        timeline.push("ensure");
        return await super.ensureCollection(spec);
      }
      override async upsert(
        records: Parameters<FakeVectorStore["upsert"]>[0],
        options?: Parameters<FakeVectorStore["upsert"]>[1],
      ) {
        timeline.push(`upsert:${records.length}`);
        return await super.upsert(records, options);
      }
    }
    const storeWithTimeline = new TimelineStore();
    const embedderWithTimeline = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        timeline.push(`embed:${texts.length}`);
        expect(options?.signal).toBeInstanceOf(AbortSignal);
        return await embedder.embedDocuments(texts, options);
      },
    };
    const batchEngine = makeEngine({
      embedBatchSize: 4,
      upsertBatchSize: 3,
      embedder: embedderWithTimeline,
      vectorStore: storeWithTimeline,
    });
    const events: IngestEvent[] = [];
    const report = await batchEngine.addDocuments(file, {
      progress: (event) => events.push(event),
    });
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
    expect(report.items[0]?.chunkCount).toBe(17);

    const embedCalls = timeline.filter((entry) => entry.startsWith("embed:"));
    const upsertCalls = timeline.filter((entry) => entry.startsWith("upsert:"));
    expect(embedCalls).toEqual(["embed:4", "embed:4", "embed:4", "embed:4", "embed:1"]);
    expect(upsertCalls).toEqual([
      "upsert:3",
      "upsert:3",
      "upsert:3",
      "upsert:3",
      "upsert:3",
      "upsert:2",
    ]);
    expect(storeWithTimeline.calls.upsertOptions.map((options) => options?.wait)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
    ]);
    expect(timeline.filter((entry) => entry === "ensure")).toHaveLength(1);
    const firstUpsert = timeline.indexOf("upsert:3");
    const lastEmbed = timeline.lastIndexOf("embed:1");
    expect(firstUpsert).toBeLessThan(lastEmbed);
    expect(timeline.indexOf("ensure")).toBeLessThan(firstUpsert);

    const progress = events.filter(
      (event): event is Extract<IngestEvent, { type: "progress" }> => event.type === "progress",
    );
    expect(
      progress.filter((event) => event.stage === "embed").map((event) => event.completed),
    ).toEqual([4, 8, 12, 16, 17]);
    expect(
      progress.filter((event) => event.stage === "upsert").map((event) => event.completed),
    ).toEqual([3, 6, 9, 12, 15, 17]);
    expect(progress[0]?.stage).toBe("embed");
    expect(store.getChunks(report.items[0]?.documentId ?? "")).toHaveLength(17);
    expect(baseStore.points.size).toBe(0);
  });

  it("rejects cross-batch embedding dimension mismatches before committing", async () => {
    const file = writeInput("dimension.pdf", "dimension-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first chunk", ["S0"]),
          makeTextBlock(documentId, 1, 1, "second chunk", ["S1"]),
        ],
      });
    let call = 0;
    const mismatchedEmbedder = {
      embedDocuments: async () => {
        call += 1;
        return call === 1 ? [[1, 0, 0, 0]] : [[1, 0, 0, 0, 0]];
      },
    };
    const dimensionEngine = makeEngine({ embedBatchSize: 1, embedder: mismatchedEmbedder });
    await expect(dimensionEngine.addDocuments(file)).rejects.toMatchObject({
      name: "EmbeddingError",
      code: "dimension_mismatch",
    });
    expect(store.counts().documents).toBe(0);
    expect(vectorStore.points.size).toBe(0);
  });

  it("processes documents in waves so later parse starts only after the previous wave commits", async () => {
    const files = ["a.pdf", "b.pdf", "c.pdf"].map((name) => writeInput(name));
    const timeline: string[] = [];
    parser.result = async (source) => {
      timeline.push(`parse:${source.filename}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `content ${source.filename}`)],
      });
    };
    const trackingEmbedder = {
      embedDocuments: async (texts: string[], options?: { signal?: AbortSignal }) => {
        timeline.push(`embed:${texts.join(",")}`);
        return await embedder.embedDocuments(texts, options);
      },
    };
    const originalCommit = store.commitDocument.bind(store);
    store.commitDocument = (input) => {
      timeline.push(`commit:${input.document.filename}`);
      return originalCommit(input);
    };
    const waveEngine = makeEngine({ parseConcurrency: 2, embedder: trackingEmbedder });
    const report = await waveEngine.addDocuments(files);
    expect(report.ingested).toBe(3);
    const parseA = timeline.indexOf("parse:a.pdf");
    const parseB = timeline.indexOf("parse:b.pdf");
    const parseC = timeline.indexOf("parse:c.pdf");
    const embedA = timeline.findIndex((entry) => entry.includes("content a.pdf"));
    const commitA = timeline.indexOf("commit:a.pdf");
    const commitB = timeline.indexOf("commit:b.pdf");
    expect(commitA).toBeGreaterThan(embedA);
    expect(commitB).toBeGreaterThan(commitA);
    expect(parseC).toBeGreaterThan(commitB);
    expect(parseA).toBeLessThan(embedA);
    expect(parseB).toBeLessThan(embedA);
  });

  it("keeps committed waves when a later wave crashes on a non-ParserError parse failure", async () => {
    const first = writeInput("wave1-a.pdf");
    const second = writeInput("wave1-b.pdf");
    const third = writeInput("wave2-c.pdf");
    parser.result = (source) => {
      if (source.filename === "wave2-c.pdf") throw new Error("wave two crash");
      return textResult(source, {
        blocks: (documentId) => [makeTextBlock(documentId, 1, 0, `content ${source.filename}`)],
      });
    };
    const waveEngine = makeEngine({ parseConcurrency: 2 });
    await expect(waveEngine.addDocuments([first, second, third])).rejects.toThrow("wave two crash");
    expect(store.counts().documents).toBe(2);
    expect(store.getDocumentByHash(sha256Hex(readFileSync(first)))).not.toBeNull();
    expect(store.getDocumentByHash(sha256Hex(readFileSync(second)))).not.toBeNull();
    expect(store.getDocumentByHash(sha256Hex(readFileSync(third)))).toBeNull();
  });

  it("cancels mid-document via AbortSignal, cleans up upserted points, and releases the lock", async () => {
    const file = writeInput("cancel.pdf", "cancel-bytes");
    parser.result = (source) =>
      textResult(source, {
        blocks: (documentId) => [
          makeTextBlock(documentId, 1, 0, "first cancel chunk", ["S0"]),
          makeTextBlock(documentId, 1, 1, "second cancel chunk", ["S1"]),
        ],
      });
    const controller = new AbortController();
    const cancelEngine = makeEngine({ embedBatchSize: 1, upsertBatchSize: 1 });
    const error = await (async () => {
      try {
        await cancelEngine.addDocuments(file, {
          signal: controller.signal,
          progress: (event) => {
            if (event.type === "progress" && event.stage === "upsert") {
              controller.abort("stop after first upsert");
            }
          },
        });
      } catch (caught) {
        return caught;
      }
      throw new Error("expected cancellation");
    })();
    expect(error).toBeInstanceOf(IngestCancelledError);
    expect((error as IngestCancelledError).code).toBe("cancelled");
    expect((error as IngestCancelledError).cause).toBe("stop after first upsert");
    expect(embedder.calls).toHaveLength(1);
    expect(vectorStore.points.size).toBe(0);
    expect(vectorStore.calls.delete).toHaveLength(1);
    expect(store.counts().documents).toBe(0);
    expect(store.getManifest()).toBeNull();
    const recovered = await makeEngine().addDocuments(file);
    expect(recovered.ingested).toBe(1);
  });

  it("maps external abort during parsing to IngestCancelledError instead of a failed item", async () => {
    const file = writeInput("parser-abort.pdf", "parser-abort-bytes");
    let markEntered: () => void = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    parser.result = (_source, context) => {
      markEntered();
      return new Promise<ParseResult>((_resolve, reject) => {
        const signal = context?.signal;
        if (signal?.aborted) {
          reject(new ParserError("aborted", { code: "aborted", retryable: false }));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => {
            reject(
              new ParserError("aborted", {
                code: "aborted",
                retryable: false,
                cause: signal.reason,
              }),
            );
          },
          { once: true },
        );
      });
    };
    const controller = new AbortController();
    const pending = makeEngine().addDocuments(file, { signal: controller.signal });
    await entered;
    controller.abort("user cancel");
    await expect(pending).rejects.toBeInstanceOf(IngestCancelledError);
    expect(store.counts().documents).toBe(0);
    expect(vectorStore.points.size).toBe(0);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort("already");
    parser.result = (source) => textResult(source);
    await expect(
      makeEngine().addDocuments(file, { signal: alreadyAborted.signal }),
    ).rejects.toBeInstanceOf(IngestCancelledError);
  });

  it("rejects concurrent writers for the same dataDir with IngestLockedError", async () => {
    const file = writeInput("locked.pdf", "locked-bytes");
    let releaseGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    let entered: () => void = () => {};
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    parser.result = async (source) => {
      entered();
      await gate;
      return textResult(source);
    };
    const engineA = makeEngine();
    const engineB = makeEngine();
    const first = engineA.addDocuments(file);
    await enteredPromise;
    const locked = await (async () => {
      try {
        await engineB.addDocuments(file);
      } catch (caught) {
        return caught;
      }
      throw new Error("expected lock conflict");
    })();
    expect(locked).toBeInstanceOf(IngestLockedError);
    expect((locked as IngestLockedError).code).toBe("ingest_locked");
    releaseGate();
    const report = await first;
    expect(report.ingested).toBe(1);
    const second = await engineB.addDocuments(file, { force: true });
    expect(second.ingested).toBe(1);
  });

  it("validates addDocuments options including AbortSignal shape", async () => {
    const file = writeInput("options.pdf", "options-bytes");
    parser.result = (source) => textResult(source);
    await expect(
      makeEngine().addDocuments(file, { signal: "not-a-signal" as unknown as AbortSignal }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      makeEngine().addDocuments(file, { progress: "nope" as unknown as () => void }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      makeEngine().addDocuments(file, { force: "yes" as unknown as boolean }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
  });
});
