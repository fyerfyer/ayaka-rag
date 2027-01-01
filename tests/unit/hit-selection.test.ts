import { describe, expect, it } from "vitest";
import type { RetrievedChunk } from "../../src/domain/chunks.js";
import { selectTopHits } from "../../src/retrieval/hit-selection.js";

function makeCandidate(chunkId: string, overrides: Partial<RetrievedChunk> = {}): RetrievedChunk {
  return {
    rank: 1,
    chunkId,
    score: 1,
    documentId: "doc-1",
    pages: [1],
    blockIds: [`b-${chunkId}`],
    text: `text ${chunkId}`,
    sectionPath: ["Section"],
    chunkType: "text",
    tableId: null,
    tableIds: [],
    cellIds: [],
    headerPath: [],
    unit: "",
    scores: { channels: { dense: 1 } },
    metadata: { chunkIndex: 0 },
    ...overrides,
  };
}

function makeTableRow(
  chunkId: string,
  tableId: string,
  overrides: Partial<RetrievedChunk> = {},
): RetrievedChunk {
  return makeCandidate(chunkId, {
    chunkType: "table_row",
    tableId,
    tableIds: [tableId],
    rowIndex: 1,
    ...overrides,
  });
}

describe("selectTopHits", () => {
  it("caps table_row chunks per table and promotes other candidates in order", () => {
    const candidates = [
      makeTableRow("row-a1", "table-a"),
      makeTableRow("row-a2", "table-a"),
      makeTableRow("row-a3", "table-a"),
      makeCandidate("text-b"),
      makeTableRow("row-c1", "table-c"),
      makeTableRow("row-a4", "table-a"),
    ];
    const selected = selectTopHits(candidates, { topK: 4, maxTableRowsPerTable: 2 });
    expect(selected.map((candidate) => candidate.chunkId)).toEqual([
      "row-a1",
      "row-a2",
      "text-b",
      "row-c1",
    ]);
    expect(candidates).toHaveLength(6);
  });

  it("counts only table_row chunks with a non-empty tableId", () => {
    const candidates = [
      makeTableRow("row-a1", "table-a"),
      makeCandidate("schema-a", { chunkType: "table_schema", tableId: "table-a" }),
      makeCandidate("cell-a", { chunkType: "table_cell", tableId: "table-a" }),
      makeTableRow("row-a2", "table-a"),
      makeTableRow("row-a3", "table-a"),
      makeTableRow("row-no-table", ""),
      makeCandidate("text-other"),
    ];
    const selected = selectTopHits(candidates, { topK: 5, maxTableRowsPerTable: 2 });
    expect(selected.map((candidate) => candidate.chunkId)).toEqual([
      "row-a1",
      "schema-a",
      "cell-a",
      "row-a2",
      "row-no-table",
    ]);
  });

  it("fills from overflow when there are not enough other candidates", () => {
    const onlyRows = [
      makeTableRow("row-a1", "table-a"),
      makeTableRow("row-a2", "table-a"),
      makeTableRow("row-a3", "table-a"),
    ];
    expect(
      selectTopHits(onlyRows, { topK: 2, maxTableRowsPerTable: 2 }).map((c) => c.chunkId),
    ).toEqual(["row-a1", "row-a2"]);
    expect(
      selectTopHits(onlyRows, { topK: 3, maxTableRowsPerTable: 2 }).map((c) => c.chunkId),
    ).toEqual(["row-a1", "row-a2", "row-a3"]);
    expect(
      selectTopHits(onlyRows, { topK: 10, maxTableRowsPerTable: 2 }).map((c) => c.chunkId),
    ).toEqual(["row-a1", "row-a2", "row-a3"]);

    const withOneOther = [
      makeTableRow("row-a1", "table-a"),
      makeTableRow("row-a2", "table-a"),
      makeTableRow("row-a3", "table-a"),
      makeCandidate("text-b"),
    ];
    expect(
      selectTopHits(withOneOther, { topK: 4, maxTableRowsPerTable: 2 }).map((c) => c.chunkId),
    ).toEqual(["row-a1", "row-a2", "row-a3", "text-b"]);
    expect(
      selectTopHits(withOneOther, { topK: 4, maxTableRowsPerTable: 2 }).map((c) => c.chunkId),
    ).toEqual(
      withOneOther
        .map((c) => c.chunkId)
        .filter((chunkId) => ["row-a1", "row-a2", "row-a3", "text-b"].includes(chunkId)),
    );
  });

  it("preserves original candidate order when overflow backfills", () => {
    const candidates = [
      makeTableRow("row-a1", "table-a"),
      makeTableRow("row-a2", "table-a"),
      makeTableRow("row-a3", "table-a"),
      makeCandidate("text-b"),
      makeTableRow("row-a4", "table-a"),
      makeCandidate("text-c"),
    ];
    const selected = selectTopHits(candidates, { topK: 4, maxTableRowsPerTable: 2 });
    expect(selected.map((c) => c.chunkId)).toEqual(["row-a1", "row-a2", "text-b", "text-c"]);
    const backfill = selectTopHits(candidates, { topK: 5, maxTableRowsPerTable: 2 });
    expect(backfill.map((c) => c.chunkId)).toEqual([
      "row-a1",
      "row-a2",
      "row-a3",
      "text-b",
      "text-c",
    ]);
    expect(candidates.map((c) => c.chunkId)).toEqual([
      "row-a1",
      "row-a2",
      "row-a3",
      "text-b",
      "row-a4",
      "text-c",
    ]);
    expect(selected.every((candidate) => candidates.includes(candidate))).toBe(true);
  });

  it("uses a custom tableRowGroupKey to cap cross-table duplicates", () => {
    const candidates = [
      makeTableRow("row-a1", "table-a"),
      makeTableRow("row-a2", "table-a"),
      makeTableRow("row-b1", "table-b"),
      makeTableRow("row-b2", "table-b"),
      makeCandidate("text-c"),
    ];
    let calls = 0;
    const selected = selectTopHits(candidates, {
      topK: 3,
      maxTableRowsPerTable: 2,
      tableRowGroupKey: (candidate) => {
        calls += 1;
        return candidate.chunkType === "table_row" ? "shared" : "should-not-happen";
      },
    });
    expect(selected.map((c) => c.chunkId)).toEqual(["row-a1", "row-a2", "text-c"]);
    expect(calls).toBe(4);
  });

  it("does not count table rows with null or missing tableId", () => {
    const rows = [
      makeCandidate("row-null-1", { chunkType: "table_row", tableId: null }),
      makeCandidate("row-null-2", { chunkType: "table_row", tableId: null }),
      makeCandidate("row-null-3", { chunkType: "table_row", tableId: null }),
    ];
    expect(selectTopHits(rows, { topK: 3, maxTableRowsPerTable: 2 }).map((c) => c.chunkId)).toEqual(
      ["row-null-1", "row-null-2", "row-null-3"],
    );
  });

  it("returns no candidates for empty input or non-positive topK", () => {
    expect(selectTopHits([], { topK: 3, maxTableRowsPerTable: 2 })).toEqual([]);
    expect(selectTopHits([makeCandidate("text-1")], { topK: 0, maxTableRowsPerTable: 2 })).toEqual(
      [],
    );
  });
});
