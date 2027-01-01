import type { LanguageCode } from "../../contracts/config.js";

const SENTENCE_SEGMENTERS = new Map<LanguageCode, Intl.Segmenter>();

function sentenceSegmenter(language: LanguageCode): Intl.Segmenter {
  const cached = SENTENCE_SEGMENTERS.get(language);
  if (cached !== undefined) return cached;
  const segmenter = new Intl.Segmenter(language, { granularity: "sentence" });
  SENTENCE_SEGMENTERS.set(language, segmenter);
  return segmenter;
}

export function truncateByUtf16Budget(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let result = "";
  for (const char of text) {
    if (result.length > 0 && result.length + char.length > maxChars) break;
    result += char;
    if (result.length >= maxChars) break;
  }
  return result;
}

export function splitTextBySentence(
  text: string,
  maxChars: number,
  language: LanguageCode,
  firstMaxChars: number = maxChars,
): string[] {
  const packed: string[] = [];
  let current = "";
  let isFirstChunk = true;
  const currentBudget = (): number => (isFirstChunk ? firstMaxChars : maxChars);
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      packed.push(trimmed);
      isFirstChunk = false;
    }
    current = "";
  };
  const appendSegment = (segment: string): void => {
    let remaining = segment;
    while (remaining.length > 0) {
      const budget = currentBudget();
      if (current.length > 0 && current.length + remaining.length > budget) {
        flush();
      }
      if (remaining.length <= currentBudget()) {
        current += remaining;
        return;
      }
      const prefix = truncateByUtf16Budget(remaining, currentBudget());
      if (prefix.length === 0) return;
      current += prefix;
      flush();
      remaining = remaining.slice(prefix.length);
    }
  };
  for (const { segment } of sentenceSegmenter(language).segment(text)) {
    if (current.trim().length === 0 && segment.trim().length === 0) continue;
    appendSegment(segment);
  }
  if (current.length > 0) {
    const trimmed = current.trim();
    if (trimmed.length > 0) packed.push(trimmed);
  }
  return packed;
}
