import path from "node:path";
import { describe, expect, it } from "vitest";
import { InvalidArgumentError } from "../../../src/errors.js";
import { validateSubmitInputs } from "../../../src/ingestion/inputs.js";
import { bytes } from "./document-inputs-helpers.js";

describe("submit input validation", () => {
  it("parses mixed path and data inputs and allows empty arrays", () => {
    const data = bytes("abc");
    expect(validateSubmitInputs([])).toEqual([]);
    expect(
      validateSubmitInputs([
        "relative/file.pdf",
        { path: "other/file.pdf", metadata: { tenant: "t1" } },
        { data, filename: "in-memory.pdf", mimeType: "application/pdf", metadata: { x: 1 } },
        { data, filename: "plain.bin", metadata: {} },
      ]),
    ).toEqual([
      { kind: "path", path: path.resolve("relative/file.pdf"), metadata: {} },
      {
        kind: "path",
        path: path.resolve("other/file.pdf"),
        metadata: { tenant: "t1" },
      },
      {
        kind: "data",
        data,
        filename: "in-memory.pdf",
        mimeType: "application/pdf",
        metadata: { x: 1 },
      },
      {
        kind: "data",
        data,
        filename: "plain.bin",
        metadata: {},
      },
    ]);
  });

  it("rejects malformed submit inputs", () => {
    const data = bytes("abc");
    const invalid: unknown[] = [
      "",
      "   ",
      null,
      42,
      { path: "" },
      { path: 42 },
      { path: "a.pdf", data, filename: "a.pdf" },
      { path: "a.pdf", filename: "override.pdf" },
      { data, filename: "" },
      { data, filename: "   " },
      { data, filename: ".." },
      { data, filename: "nested/a.pdf" },
      { data: "abc", filename: "a.pdf" },
      { data: new ArrayBuffer(3), filename: "a.pdf" },
      { data, filename: "a.pdf", mimeType: "" },
      { data, filename: "a.pdf", extra: 1 },
      { data, filename: "a.pdf", metadata: { nested: { a: 1 } } },
    ];
    for (const item of invalid) {
      expect(() => validateSubmitInputs(item)).toThrow(InvalidArgumentError);
    }
  });
});
