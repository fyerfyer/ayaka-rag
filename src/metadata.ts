import type { UserMetadata } from "./contracts/documents.js";
import { InvalidArgumentError } from "./errors.js";

export const MAX_METADATA_KEYS = 32;
export const MAX_METADATA_KEY_LENGTH = 64;
export const MAX_METADATA_STRING_LENGTH = 1000;

const METADATA_KEY_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
const RESERVED_METADATA_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface ValidateUserMetadataOptions {
  allowEmpty?: boolean;
  label?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Strictly validates flat user metadata (string/number/boolean values only) and
 * returns a defensive copy. Rejects non-plain objects, reserved keys, invalid
 * key syntax, oversized strings, non-finite numbers, and nested values.
 */
export function validateUserMetadata(
  input: unknown,
  options: ValidateUserMetadataOptions = {},
): UserMetadata {
  const label = options.label ?? "metadata";
  const allowEmpty = options.allowEmpty ?? true;
  if (!isPlainObject(input)) {
    throw new InvalidArgumentError(`${label} must be a plain object`);
  }
  const keys = Object.keys(input);
  if (keys.length === 0) {
    if (!allowEmpty) {
      throw new InvalidArgumentError(`${label} must not be empty`);
    }
    return {};
  }
  if (keys.length > MAX_METADATA_KEYS) {
    throw new InvalidArgumentError(`${label} must have at most ${MAX_METADATA_KEYS} keys`);
  }
  const result: UserMetadata = {};
  for (const key of keys) {
    if (RESERVED_METADATA_KEYS.has(key)) {
      throw new InvalidArgumentError(`${label} must not contain reserved key ${key}`);
    }
    if (!METADATA_KEY_PATTERN.test(key)) {
      throw new InvalidArgumentError(
        `${label} key ${JSON.stringify(key)} must match ^[A-Za-z0-9_.-]{1,${MAX_METADATA_KEY_LENGTH}}$`,
      );
    }
    const value = input[key];
    if (typeof value === "string") {
      if (value.length > MAX_METADATA_STRING_LENGTH) {
        throw new InvalidArgumentError(
          `${label}.${key} must be a string of at most ${MAX_METADATA_STRING_LENGTH} characters`,
        );
      }
      result[key] = value;
    } else if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new InvalidArgumentError(`${label}.${key} must be a finite number`);
      }
      result[key] = value;
    } else if (typeof value === "boolean") {
      result[key] = value;
    } else {
      throw new InvalidArgumentError(`${label}.${key} must be a string, finite number, or boolean`);
    }
  }
  return result;
}
