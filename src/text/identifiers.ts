import { isIP } from "node:net";
import { InvalidArgumentError } from "../errors.js";
import { normalizeSearchSurface } from "./normalize.js";

export interface IdentifierCues {
  simpleCueWords: readonly string[];
  phraseCuePatterns: readonly string[];
  periodPrefixes: readonly string[];
}

export const DEFAULT_ENGLISH_IDENTIFIER_CUES: IdentifierCues = {
  simpleCueWords: [
    "identifier",
    "identifiers",
    "id",
    "ids",
    "code",
    "codes",
    "uuid",
    "guid",
    "doi",
    "url",
    "urls",
    "link",
    "links",
    "isbn",
    "issn",
    "arxiv",
    "accession",
    "serial",
    "serials",
    "ticket",
    "tickets",
  ],
  phraseCuePatterns: [
    "reference number",
    "reference numbers",
    "reference no",
    "reference nos",
    "document number",
    "document numbers",
    "document no",
    "document nos",
    "form number",
    "form numbers",
    "form no",
    "form nos",
    "reference #",
    "reference#",
    "document #",
    "document#",
    "form #",
    "form#",
  ],
  periodPrefixes: ["FY", "CY", "Q", "H", "MONTH", "WEEK", "YEAR", "PRE", "BEGINNING", "OF", "IN"],
};

interface ExactIdentifierOptions {
  maxTerms?: number;
  cues?: IdentifierCues;
}

type ExactIdentifierKind =
  | "url"
  | "doi"
  | "uuid"
  | "email"
  | "ipv4"
  | "structured_code"
  | "separated_code"
  | "compact_code";

export interface ExactIdentifierMatch {
  value: string;
  kind: ExactIdentifierKind;
  strong: boolean;
}

interface RawIdentifierMatch {
  value: string;
  index: number;
  end: number;
  kind: ExactIdentifierKind;
  strong: boolean;
}

const DEFAULT_MAX_TERMS = 4;

const URL_RE = /https?:\/\/[^\s<>"'\x60]+/gi;
const DOI_RE = /(?<![A-Za-z0-9])10\.\d{4,9}\/[^\s"'<>]+/g;
const UUID_RE =
  /(?<![0-9a-fA-F])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F])/g;
const EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}(?![A-Za-z0-9-])/g;
const IPV4_RE = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const STRUCTURED_CODE_RE =
  /(?<![A-Za-z0-9_])(?:[A-Za-z][A-Za-z0-9]{0,7}(?:[_/][A-Za-z0-9]{1,8})+|[A-Z]{2,8})[ \t\u00A0\u3000]*[-–—]?[ \t\u00A0\u3000]*\d+(?:\.\d+)*(?:[ \t\u00A0\u3000]*[-–—][ \t\u00A0\u3000]*\d{2,4})?(?::[ \t\u00A0\u3000]*\d{2,4})?(?![A-Za-z0-9_]|[-./](?=[A-Za-z0-9]))/g;
const SEPARATED_CODE_RE =
  /(?<![A-Za-z0-9_-])[A-Z]{2,}(?:[-_][A-Z0-9]{3,})(?:[-_][A-Z0-9]{2,})*(?![A-Za-z0-9_-])/g;
const COMPACT_CODE_RE = /(?<![A-Za-z0-9_-])[A-Za-z0-9]{5,}(?![A-Za-z0-9_-])/g;

function countChar(value: string, char: string): number {
  let count = 0;
  for (const current of value) {
    if (current === char) count += 1;
  }
  return count;
}

function trimTrailingPunctuation(value: string): string {
  let result = value;
  while (result.length > 0) {
    const last = result[result.length - 1] ?? "";
    if (".,;:!?\x60".includes(last)) {
      result = result.slice(0, -1);
      continue;
    }
    if (last === ")" || last === "]" || last === "}") {
      const opener = last === ")" ? "(" : last === "]" ? "[" : "{";
      if (countChar(result, last) > countChar(result, opener)) {
        result = result.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return result;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function cueSource(cue: string): string | null {
  const trimmed = cue.trim();
  if (trimmed.length === 0) return null;
  const escaped = escapeRegExp(trimmed).replace(/\s+/g, "\\s+");
  const first = trimmed[0] ?? "";
  const last = trimmed[trimmed.length - 1] ?? "";
  const prefix = /[A-Za-z0-9_]/.test(first) ? "(?<![A-Za-z0-9_])" : "";
  const suffix = /[A-Za-z0-9_]/.test(last) ? "(?![A-Za-z0-9_])" : "";
  return `${prefix}${escaped}${suffix}`;
}

function compileCueRegex(cues: IdentifierCues): RegExp | null {
  const sources: string[] = [];
  for (const cue of cues.simpleCueWords) {
    const source = cueSource(cue);
    if (source !== null) sources.push(source);
  }
  for (const cue of cues.phraseCuePatterns) {
    const source = cueSource(cue);
    if (source !== null) sources.push(source);
  }
  if (sources.length === 0) return null;
  return new RegExp(`(?:${sources.join("|")})`, "i");
}

export function normalizeIdentifierKey(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function isValidStructuredCode(raw: string, cues: IdentifierCues): boolean {
  const compact = raw.replace(/[ \t\u00A0\u3000]+/g, "");
  if (!/\d/.test(raw) || !/[A-Za-z]/.test(raw)) return false;
  if (!/[^A-Za-z0-9]/.test(raw)) return false;
  if (hasPeriodPrefix(compact, cues.periodPrefixes)) return false;
  if (/^[A-Za-z]{2,8}-\d{1,2}$/.test(compact)) return false;
  const hasExplicitCodeShape =
    /[_/]/.test(raw) ||
    /\d\.\d/.test(raw) ||
    /:[ \t\u00A0\u3000]*\d/.test(raw) ||
    /[A-Za-z0-9][ \t\u00A0\u3000]*[-–—][ \t\u00A0\u3000]*\d/.test(raw);
  if (!hasExplicitCodeShape) {
    const digitRuns = raw.match(/\d+/g) ?? [];
    if (digitRuns.length !== 1) return false;
    const digits = digitRuns[0] ?? "";
    if (digits.length < 4) return false;
    if (/^(?:19|20)\d{2}$/.test(digits)) return false;
  }
  return true;
}

export function extractStructuredIdentifierKeys(
  text: string,
  options?: { cues?: IdentifierCues },
): string[] {
  const cues = options?.cues ?? DEFAULT_ENGLISH_IDENTIFIER_CUES;
  const keys = new Set<string>();
  for (const match of text.matchAll(STRUCTURED_CODE_RE)) {
    if (!isValidStructuredCode(match[0], cues)) continue;
    const key = normalizeIdentifierKey(match[0]);
    if (key.length > 0) keys.add(key);
  }
  return [...keys];
}

export function compactStructuredIdentifier(value: string): string | null {
  const trimmed = value.trim();
  for (const match of trimmed.matchAll(STRUCTURED_CODE_RE)) {
    if (match[0].trim() !== trimmed) continue;
    if (!isValidStructuredCode(match[0], DEFAULT_ENGLISH_IDENTIFIER_CUES)) return null;
    return normalizeIdentifierKey(match[0]);
  }
  return null;
}

function hasPeriodPrefix(value: string, periodPrefixes: readonly string[]): boolean {
  const normalized = value.replace(/[-_]/g, "").toLowerCase();
  for (const prefix of periodPrefixes) {
    const normalizedPrefix = prefix.trim().replace(/[-_]/g, "").toLowerCase();
    if (normalizedPrefix.length === 0) continue;
    if (!normalized.startsWith(normalizedPrefix)) continue;
    const next = normalized.charAt(normalizedPrefix.length);
    if (next >= "0" && next <= "9") return true;
  }
  return false;
}

export function hasIdentifierCue(
  text: string,
  cues: IdentifierCues = DEFAULT_ENGLISH_IDENTIFIER_CUES,
): boolean {
  const pattern = compileCueRegex(cues);
  return pattern?.test(text) ?? false;
}

function overlapsAccepted(accepted: RawIdentifierMatch[], start: number, end: number): boolean {
  return accepted.some((match) => start < match.end && end > match.index);
}

function collectPattern(
  text: string,
  pattern: RegExp,
  accepted: RawIdentifierMatch[],
  build: (raw: string) => Omit<RawIdentifierMatch, "index" | "end"> | null,
): void {
  for (const match of text.matchAll(pattern)) {
    const raw = match[0];
    const start = match.index ?? 0;
    const built = build(raw);
    if (built === null) continue;
    const end = start + raw.length;
    if (built.value.length === 0) continue;
    if (overlapsAccepted(accepted, start, end)) continue;
    accepted.push({ ...built, index: start, end });
  }
}

function findIdentifierMatches(text: string, cues: IdentifierCues): RawIdentifierMatch[] {
  const accepted: RawIdentifierMatch[] = [];

  collectPattern(text, URL_RE, accepted, (raw) => {
    const cleaned = trimTrailingPunctuation(raw);
    if (cleaned.length === 0) return null;
    try {
      const parsed = new URL(cleaned);
      if (
        (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
        !parsed.hostname.includes(".")
      ) {
        return null;
      }
      return { value: cleaned, kind: "url", strong: true };
    } catch {
      return null;
    }
  });

  collectPattern(text, DOI_RE, accepted, (raw) => {
    const cleaned = trimTrailingPunctuation(raw);
    const slash = cleaned.indexOf("/");
    if (!/^10\.\d{4,9}\//.test(cleaned) || slash < 0 || slash === cleaned.length - 1) {
      return null;
    }
    return { value: cleaned, kind: "doi", strong: true };
  });

  collectPattern(text, UUID_RE, accepted, (raw) => ({
    value: raw,
    kind: "uuid",
    strong: true,
  }));

  collectPattern(text, EMAIL_RE, accepted, (raw) => {
    const at = raw.lastIndexOf("@");
    if (at <= 0) return null;
    const local = raw.slice(0, at);
    if (local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
    return { value: raw, kind: "email", strong: true };
  });

  collectPattern(text, IPV4_RE, accepted, (raw) =>
    isIP(raw) === 4 ? { value: raw, kind: "ipv4", strong: true } : null,
  );

  collectPattern(text, STRUCTURED_CODE_RE, accepted, (raw) => {
    if (!isValidStructuredCode(raw, cues)) return null;
    const value = normalizeSearchSurface(raw);
    if (value.length === 0) return null;
    return { value, kind: "structured_code", strong: true };
  });

  collectPattern(text, SEPARATED_CODE_RE, accepted, (raw) => {
    if (!/[\d]/.test(raw) || !/[A-Z]/.test(raw)) return null;
    if (hasPeriodPrefix(raw, cues.periodPrefixes)) return null;
    return { value: raw, kind: "separated_code", strong: true };
  });

  if (hasIdentifierCue(text, cues)) {
    collectPattern(text, COMPACT_CODE_RE, accepted, (raw) => {
      if (!/[A-Za-z]/.test(raw) || !/\d/.test(raw)) return null;
      if (hasPeriodPrefix(raw, cues.periodPrefixes)) return null;
      return { value: raw, kind: "compact_code", strong: false };
    });
  }

  accepted.sort((left, right) => left.index - right.index);
  const seen = new Set<string>();
  const deduped: RawIdentifierMatch[] = [];
  for (const match of accepted) {
    if (seen.has(match.value)) continue;
    seen.add(match.value);
    deduped.push(match);
  }
  return deduped;
}

function resolveMaxTerms(options?: ExactIdentifierOptions): number {
  const maxTerms = options?.maxTerms ?? DEFAULT_MAX_TERMS;
  if (!Number.isInteger(maxTerms) || maxTerms < 1) {
    throw new InvalidArgumentError("maxTerms must be a positive integer");
  }
  return maxTerms;
}

export function extractExactIdentifierMatches(
  text: string,
  options?: ExactIdentifierOptions,
): ExactIdentifierMatch[] {
  const maxTerms = resolveMaxTerms(options);
  const cues = options?.cues ?? DEFAULT_ENGLISH_IDENTIFIER_CUES;
  return findIdentifierMatches(text, cues)
    .slice(0, maxTerms)
    .map((match) => ({
      value: match.value,
      kind: match.kind,
      strong: match.strong,
    }));
}

export function extractExactIdentifiers(text: string, options?: ExactIdentifierOptions): string[] {
  return extractExactIdentifierMatches(text, options).map((match) => match.value);
}
