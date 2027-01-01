export function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.aborted === "boolean" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

export function isTimeoutLike(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === "TimeoutError" || /timed?\s*out|timeout/i.test(error.message);
  }
  return false;
}

export function isAbortLike(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  createError?: () => unknown,
): Promise<T> {
  if (signal === undefined) return promise;
  const makeError = createError ?? (() => abortReason(signal));
  if (signal.aborted) return Promise.reject(makeError());
  return new Promise<T>((resolve, reject) => {
    function cleanup(): void {
      signal?.removeEventListener("abort", onAbort);
    }
    function onAbort(): void {
      cleanup();
      reject(makeError());
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}
