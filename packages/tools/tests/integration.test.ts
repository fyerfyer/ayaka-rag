import { InvalidArgumentError, type Rag } from "@ayaka-rag/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mediaResult } from "../../../tests/unit/facade/document-lifecycle-helpers.js";
import {
  bytes,
  createDocumentInputsHarness,
} from "../../../tests/unit/ingestion/document-inputs-helpers.js";
import { createRagTools } from "../src/index.js";

const harness = createDocumentInputsHarness();

describe("@ayaka-rag/tools integration with real Rag + fake services", () => {
  let instance: Rag;

  beforeEach(async () => {
    const ctx = await harness.setup();
    ctx.parser.result = mediaResult;
    instance = await harness.openRag();
    const report = await (
      await instance.submitDocuments({
        data: bytes("alpha body content Revenue 100 alpha figure caption"),
        filename: "media.pdf",
        mimeType: "application/pdf",
        metadata: { tenant: "acme" },
      })
    ).wait({ timeoutMs: 5000 });
    expect(report).toMatchObject({ total: 1, ingested: 1, skipped: 0, failed: 0 });
  });

  afterEach(async () => {
    await harness.cleanup();
  });

  it("executes search, get_document, get_table and get_media end to end", async () => {
    const tools = createRagTools(instance);

    const searchResult = await tools.search.execute({
      query: "alpha",
      topK: 5,
      filters: { metadata: { tenant: "acme" } },
    });
    expect(searchResult.contractVersion).toBe("5");
    expect(searchResult.hits.length).toBeGreaterThan(0);
    expect(searchResult.context.length).toBeGreaterThan(0);
    const firstHit = searchResult.hits[0];
    expect(firstHit?.citation.chunkId).toBeTruthy();
    expect(firstHit?.citation.source.version).toBe(1);

    const documentId = firstHit?.citation.documentId;
    if (documentId === undefined) throw new Error("expected documentId");
    const document = await tools.get_document.execute({ documentId });
    expect(document).toMatchObject({
      id: documentId,
      sourcePath: "memory:media.pdf",
      version: 1,
      userMetadata: { tenant: "acme" },
    });
    await expect(tools.get_document.execute({ documentId: "doc-missing" })).resolves.toBeNull();

    const tableSearch = await tools.search.execute({ query: "Revenue 100", topK: 5 });
    const tableHit = tableSearch.hits.find((hit) => hit.citation.locator.tableId !== undefined);
    if (tableHit?.citation.locator.tableId === undefined) {
      throw new Error("expected table citation");
    }
    const table = await tools.get_table.execute({ tableId: tableHit.citation.locator.tableId });
    expect(table).not.toBeNull();
    expect(table?.table.id).toBe(tableHit.citation.locator.tableId);
    expect(table?.cells.length).toBeGreaterThan(0);
    await expect(tools.get_table.execute({ tableId: "t-missing" })).resolves.toBeNull();

    const mediaSearch = await tools.search.execute({ query: "alpha figure caption", topK: 8 });
    const mediaRef = mediaSearch.hits
      .flatMap((hit) =>
        (hit.citation.media ?? []).map((mediaRef) => ({
          documentId: hit.citation.documentId,
          assetName: mediaRef.assetName,
        })),
      )
      .find((entry) => entry.assetName !== undefined);
    if (mediaRef?.assetName === undefined) throw new Error("expected media citation");
    const media = await tools.get_media.execute({
      documentId: mediaRef.documentId,
      assetName: mediaRef.assetName,
    });
    expect(media).not.toBeNull();
    expect(media).toMatchObject({
      documentId: mediaRef.documentId,
      name: "figure.png",
      mimeType: "image/png",
      byteLength: 3,
    });
    expect(Array.from(Buffer.from(media?.dataBase64 ?? "", "base64"))).toEqual([9, 8, 7]);
    await expect(
      tools.get_media.execute({ documentId: mediaRef.documentId, assetName: "missing.png" }),
    ).resolves.toBeNull();

    await expect(
      tools.search.execute({ query: "alpha", filters: { unknown: "x" } as never }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    await expect(
      tools.search.execute({ query: "alpha", filters: { metadata: {} } }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);

    const documentsAfter = await instance.listDocuments();
    expect(documentsAfter).toHaveLength(1);
    expect(documentsAfter[0]?.id).toBe(documentId);
  });
});
