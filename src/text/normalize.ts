export function normalizePhrase(value: string): string {
  return value.toLowerCase().trim().replace(/\s+/g, " ");
}

export function normalizeText(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}
