import { describe, expect, it } from "vitest";
import type { UserMetadata } from "../../../src/contracts/documents.js";
import { InvalidArgumentError } from "../../../src/errors.js";
import { validateUserMetadata } from "../../../src/metadata.js";

describe("metadata validation", () => {
  it("accepts flat string/number/boolean metadata and returns a defensive copy", () => {
    const input: UserMetadata = {
      tenant: "acme",
      "org_unit.v2-level": 7,
      score: -1.5,
      published: true,
      ["a".repeat(64)]: "b".repeat(1000),
    };
    const validated = validateUserMetadata(input);
    expect(validated).toEqual(input);
    expect(validated).not.toBe(input);
    expect(validateUserMetadata({}, { allowEmpty: true })).toEqual({});
  });

  it("rejects invalid metadata shapes, keys, counts, and values", () => {
    const invalidShapes: unknown[] = [
      null,
      undefined,
      "text",
      42,
      true,
      [],
      new Date(),
      new Uint8Array([1]),
    ];
    for (const value of invalidShapes) {
      expect(() => validateUserMetadata(value)).toThrow(InvalidArgumentError);
    }
    expect(() => validateUserMetadata({}, { allowEmpty: false })).toThrow(InvalidArgumentError);

    const nested: unknown = JSON.parse('{"__proto__":"x"}');
    const tooMany = Object.fromEntries(
      Array.from({ length: 33 }, (_, index) => [`key${index}`, index]),
    );
    const invalidObjects: unknown[] = [
      nested,
      { constructor: "x" },
      { prototype: "x" },
      { "": "x" },
      { "bad key": "x" },
      { "a/b": "x" },
      { 中文: "x" },
      { ["k".repeat(65)]: "x" },
      tooMany,
      { nested: { a: 1 } },
      { list: [1, 2] },
      { nothing: null },
      { missing: undefined },
      { nan: Number.NaN },
      { inf: Number.POSITIVE_INFINITY },
      { negInf: Number.NEGATIVE_INFINITY },
      { big: 1n },
      { long: "x".repeat(1001) },
    ];
    for (const value of invalidObjects) {
      expect(() => validateUserMetadata(value)).toThrow(InvalidArgumentError);
    }
  });
});
