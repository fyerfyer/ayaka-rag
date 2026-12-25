import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError } from "./errors.js";

export type LanguageCode = "en" | "zh";

export interface LanguageResource {
  language: LanguageCode;
  version: number;
  genericTitlePrefixes: string[];
  stopwords: ReadonlySet<string>;
  stopwordList: readonly string[];
}

let cachedResourcesDir: string | null = null;

function resolveResourcesDir(): string {
  if (cachedResourcesDir !== null) return cachedResourcesDir;
  const candidates = [
    fileURLToPath(new URL("./resources/", import.meta.url)),
    fileURLToPath(new URL("../resources/", import.meta.url)),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedResourcesDir = candidate;
      return candidate;
    }
  }
  throw new ConfigError(
    `Cannot locate bundled resources directory (looked in: ${candidates.join(", ")})`,
    { code: "missing_resource" },
  );
}

function readJson(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as unknown;
  } catch (error) {
    throw new ConfigError(`Cannot read package resource ${filePath}: ${String(error)}`, {
      code: "missing_resource",
      cause: error,
    });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringArray(value: unknown, field: string, source: string): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ConfigError(`Resource ${source} field ${field} must be a string array`, {
      code: "missing_resource",
    });
  }
  return value as string[];
}

export function loadLanguageResource(
  language: string,
  options?: { resourcesDir?: string },
): LanguageResource {
  if (language !== "en" && language !== "zh") {
    throw new ConfigError(`Unknown language ${JSON.stringify(language)}; expected "en" or "zh"`, {
      code: "unknown_language",
    });
  }
  const resourcesDir = options?.resourcesDir ?? resolveResourcesDir();
  const languageFile = path.join(resourcesDir, "languages", `${language}.json`);
  const raw = readJson(languageFile);
  if (!isRecord(raw)) {
    throw new ConfigError(`Language resource ${languageFile} must be an object`, {
      code: "missing_resource",
    });
  }
  if (raw.language !== language) {
    throw new ConfigError(
      `Language resource ${languageFile} declares language ${JSON.stringify(raw.language)}, expected ${JSON.stringify(language)}`,
      { code: "missing_resource" },
    );
  }
  if (typeof raw.version !== "number" || !Number.isInteger(raw.version)) {
    throw new ConfigError(`Language resource ${languageFile} has invalid version`, {
      code: "missing_resource",
    });
  }
  const genericTitlePrefixes = readStringArray(
    raw.genericTitlePrefixes ?? [],
    "genericTitlePrefixes",
    languageFile,
  );
  if (typeof raw.stopwordsFile !== "string" || !raw.stopwordsFile.trim()) {
    throw new ConfigError(`Language resource ${languageFile} is missing stopwordsFile`, {
      code: "missing_resource",
    });
  }
  const stopwordsPath = path.resolve(resourcesDir, raw.stopwordsFile);
  if (!stopwordsPath.startsWith(resourcesDir)) {
    throw new ConfigError(`Language resource ${languageFile} has unsafe stopwordsFile path`, {
      code: "missing_resource",
    });
  }
  const stopwordRaw = readJson(stopwordsPath);
  if (!isRecord(stopwordRaw) || stopwordRaw.language !== language) {
    throw new ConfigError(
      `Stopword resource ${stopwordsPath} does not match language ${language}`,
      {
        code: "missing_resource",
      },
    );
  }
  for (const metadataField of ["source", "sourceUrl", "license", "upstreamVersion"]) {
    const value = stopwordRaw[metadataField];
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new ConfigError(
        `Stopword resource ${stopwordsPath} is missing metadata field ${metadataField}`,
        { code: "missing_resource" },
      );
    }
  }
  const stopwordList = readStringArray(stopwordRaw.stopwords, "stopwords", stopwordsPath)
    .map((word) => word.normalize("NFKC").toLowerCase().trim())
    .filter((word) => word.length > 0);
  const stopwords = new Set(stopwordList);
  if (stopwords.size === 0) {
    throw new ConfigError(`Stopword resource ${stopwordsPath} contains no stopwords`, {
      code: "missing_resource",
    });
  }
  return {
    language,
    version: raw.version,
    genericTitlePrefixes,
    stopwords,
    stopwordList: [...stopwords],
  };
}
