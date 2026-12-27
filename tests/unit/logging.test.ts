import { describe, expect, it, vi } from "vitest";
import {
  clipText,
  errorMessage,
  type LogEntry,
  notifyErrorSafely,
  redactSecrets,
  sanitizeErrorMessage,
  writeDefaultLog,
} from "../../src/logging.js";

function captureStderr(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation(((
    chunk: string | Uint8Array,
  ) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write);
  return { chunks, restore: () => spy.mockRestore() };
}

describe("logging helpers", () => {
  it("clips text to the requested length with an ellipsis", () => {
    expect(clipText("short")).toBe("short");
    expect(clipText("abcdef", 6)).toBe("abcdef");
    expect(clipText("abcdef", 5)).toBe("ab...");
    expect(clipText("abcdef", 3)).toBe("abc");
    expect(clipText("abcdef", 2)).toBe("ab");
    expect(clipText("x".repeat(600))).toHaveLength(500);
    expect(clipText("x".repeat(600)).endsWith("...")).toBe(true);
  });

  it("returns the raw error message from errorMessage", () => {
    expect(errorMessage(new Error("boom\nsecond line"))).toBe("boom\nsecond line");
    expect(errorMessage("plain failure")).toBe("plain failure");
    expect(errorMessage(42)).toBe("42");
  });

  it("builds a single-line sanitized error message bounded to 500 chars", () => {
    expect(sanitizeErrorMessage(new RangeError("bad\n\tvalue"))).toBe("RangeError: bad value");
    expect(sanitizeErrorMessage("plain text")).toBe("plain text");
    const long = sanitizeErrorMessage(new Error("x".repeat(1000)));
    expect(long).toHaveLength(500);
    expect(long.startsWith("Error: ")).toBe(true);
    expect(long.endsWith("...")).toBe(true);
  });

  it("redacts all occurrences of each non-empty secret", () => {
    const key = "secret-key";
    expect(redactSecrets(`a ${key} b ${key}`, [key, undefined, "", "absent"])).toBe(
      "a [REDACTED] b [REDACTED]",
    );
    expect(redactSecrets(`${key} and other-token`, [key, "other-token"])).toBe(
      "[REDACTED] and [REDACTED]",
    );
    expect(redactSecrets("clean text", [undefined, ""])).toBe("clean text");
  });

  it("writes a single-line scoped log entry to stderr and restores stderr", () => {
    const { chunks, restore } = captureStderr();
    try {
      writeDefaultLog({ level: "error", scope: "queue", message: "boom" });
      writeDefaultLog({
        level: "warn",
        scope: "queue",
        message: `line1\nline2 ${"x".repeat(600)}`,
      });
    } finally {
      restore();
    }
    expect(chunks[0]).toBe("[ayaka-rag queue] boom\n");
    const longOutput = chunks[1] ?? "";
    const prefix = "[ayaka-rag queue] ";
    expect(longOutput.startsWith(`${prefix}line1 line2 `)).toBe(true);
    expect(longOutput.endsWith("\n")).toBe(true);
    const lines = longOutput.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    expect(longOutput.slice(prefix.length, -1)).toHaveLength(500);
  });

  it("invokes a healthy error handler without logging", () => {
    const seen: Error[] = [];
    const entries: LogEntry[] = [];
    const error = new Error("original");
    notifyErrorSafely(
      (value) => {
        seen.push(value);
      },
      error,
      (entry) => {
        entries.push(entry);
      },
    );
    expect(seen).toEqual([error]);
    expect(entries).toEqual([]);
  });

  it("isolates a throwing handler and logs both errors to the supplied sink", () => {
    const entries: LogEntry[] = [];
    const original = new Error("original failure");
    const handlerError = new TypeError("handler exploded");
    expect(() => {
      notifyErrorSafely(
        () => {
          throw handlerError;
        },
        original,
        (entry) => {
          entries.push(entry);
        },
      );
    }).not.toThrow();
    expect(entries).toEqual([
      {
        level: "error",
        scope: "queue",
        message: "Error: original failure",
        error: original,
      },
      {
        level: "error",
        scope: "queue",
        message: "TypeError: handler exploded",
        error: handlerError,
      },
    ]);
  });

  it("logs a throwing handler's original and handler errors to stderr by default", () => {
    const { chunks, restore } = captureStderr();
    try {
      expect(() => {
        notifyErrorSafely(() => {
          throw new Error("handler boom");
        }, new Error("original boom"));
      }).not.toThrow();
    } finally {
      restore();
    }
    const output = chunks.join("");
    expect(output).toContain("[ayaka-rag queue] Error: original boom\n");
    expect(output).toContain("[ayaka-rag queue] Error: handler boom\n");
    expect(output.trimEnd().split("\n")).toHaveLength(2);
  });

  it("swallows a throwing log sink when isolating handler errors", () => {
    expect(() => {
      notifyErrorSafely(
        () => {
          throw new Error("handler failure");
        },
        new Error("original failure"),
        () => {
          throw new Error("sink failure");
        },
      );
    }).not.toThrow();
  });
});
