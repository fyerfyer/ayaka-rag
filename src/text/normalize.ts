const INVISIBLE_CHARS = /[\u00AD\u200B-\u200D\u2060\uFEFF]/g;
const DASH_CHARS = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

function normalizeSurfaceCore(value: string): string {
  let text = value.normalize("NFKC").replace(INVISIBLE_CHARS, "").replace(DASH_CHARS, "-");
  // Unify punctuation-only separators without gluing word/number tokens.
  text = text.replace(/([A-Za-z0-9])[ \t\u00A0\u3000]*\/[ \t\u00A0\u3000]*([A-Za-z0-9])/g, "$1/$2");
  text = text.replace(/(\d)[ \t\u00A0\u3000]*-[ \t\u00A0\u3000]*(?=\d)/g, "$1-");
  // Mixed CJK / Latin-digit boundaries: "图 4" and "图4" collapse to the same surface.
  text = text.replace(/(\p{Script=Han})[ \t\u00A0\u3000]+(?=[A-Za-z0-9])/gu, "$1");
  text = text.replace(/([A-Za-z0-9])[ \t\u00A0\u3000]+(?=\p{Script=Han})/gu, "$1");
  return text;
}

export function normalizeSearchSurface(value: string): string {
  return normalizeSurfaceCore(value)
    .replace(/[^\S\r\n]+/g, " ")
    .trim();
}

export function normalizeSearchText(value: string): string {
  return normalizeSearchSurface(value).toLowerCase();
}

export function normalizeEmbeddingText(value: string): string {
  return normalizeSurfaceCore(value)
    .replace(/\r\n?/g, "\n")
    .replace(/[^\S\n]+/g, " ")
    .trim();
}

export function normalizePhrase(value: string): string {
  return value.toLowerCase().trim().replace(/\s+/g, " ");
}

export function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}
