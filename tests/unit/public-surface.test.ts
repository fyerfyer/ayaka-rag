import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type {
  Block,
  CollectionSpec,
  ImageAsset,
  Page,
  ParseContext,
  ParseResult,
  Parser,
  ParserSource,
  SourceRef,
  VectorFilters,
  VectorHit,
  VectorPayload,
  VectorPointRef,
  VectorQuery,
  VectorRecord,
  VectorStore,
} from "../../src/adapters.js";
import type { Document, Table, TableCell } from "../../src/contracts/documents.js";
import type {
  ChunkType,
  CitationSource,
  EvidenceItem,
  EvidenceScores,
  SearchOptions,
  SearchTraceEvent,
} from "../../src/contracts/retrieval.js";
import type { KBStatus } from "../../src/contracts/status.js";
import * as api from "../../src/index.js";

const root = path.resolve(import.meta.dirname, "../..");

type Expect<T extends true> = T;

type DocumentHasNoInternalFields = Expect<
  "parserFingerprint" extends keyof Document
    ? false
    : "normalizerVersion" extends keyof Document
      ? false
      : "metadata" extends keyof Document
        ? false
        : true
>;
type KBStatusHasNoManifest = Expect<"manifest" extends keyof KBStatus ? false : true>;
type EvidenceChunkTypeIsChunkType = Expect<
  EvidenceItem["chunkType"] extends ChunkType
    ? ChunkType extends EvidenceItem["chunkType"]
      ? true
      : false
    : false
>;
type EvidenceScoresIsRequired = Expect<undefined extends EvidenceItem["scores"] ? false : true>;
type EvidenceScoresChannelsIsRequired = Expect<
  undefined extends EvidenceScores["channels"] ? false : true
>;
type CitationSourceRequiredFields = Expect<
  undefined extends CitationSource["uri"]
    ? false
    : undefined extends CitationSource["filename"]
      ? false
      : undefined extends CitationSource["contentHash"]
        ? false
        : undefined extends CitationSource["version"]
          ? false
          : true
>;
type CitationSourceParserVersionIsOptional = Expect<
  undefined extends CitationSource["parserVersion"] ? true : false
>;
type OnTraceAcceptsSyncAndAsync = Expect<
  ((event: SearchTraceEvent) => void) extends NonNullable<SearchOptions["onTrace"]>
    ? ((event: SearchTraceEvent) => Promise<void>) extends NonNullable<SearchOptions["onTrace"]>
      ? true
      : false
    : false
>;
type AdaptersSpiTypes = [
  Parser,
  ParserSource,
  SourceRef,
  ParseContext,
  ParseResult,
  Page,
  Block,
  ImageAsset,
  VectorStore,
  CollectionSpec,
  VectorPayload,
  VectorRecord,
  VectorFilters,
  VectorQuery,
  VectorHit,
  VectorPointRef,
  Table,
  TableCell,
];

const compileTimeContractChecks:
  | [
      DocumentHasNoInternalFields,
      KBStatusHasNoManifest,
      EvidenceChunkTypeIsChunkType,
      EvidenceScoresIsRequired,
      EvidenceScoresChannelsIsRequired,
      CitationSourceRequiredFields,
      CitationSourceParserVersionIsOptional,
      OnTraceAcceptsSyncAndAsync,
      AdaptersSpiTypes,
    ]
  | null = null;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

function importSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(/from\s+["']([^"']+)["']/g)) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  for (const match of source.matchAll(/import\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    if (match[1] !== undefined) specifiers.push(match[1]);
  }
  return specifiers;
}

describe("public contract surface v5", () => {
  it("exposes only the curated runtime API and CONTRACT_VERSION 5", () => {
    expect(compileTimeContractChecks).toBeNull();
    expect(api.CONTRACT_VERSION).toBe("5");
    expect(Object.keys(api).sort()).toEqual(
      [
        "AyakaRagError",
        "CONTRACT_VERSION",
        "ConfigError",
        "EmbeddingError",
        "IndexNotReadyError",
        "IngestCancelledError",
        "IngestLockedError",
        "InvalidArgumentError",
        "JobError",
        "JobHandle",
        "ParserError",
        "Rag",
        "RagLockedError",
        "RerankError",
        "StorageError",
        "VectorStoreError",
      ].sort(),
    );
    for (const forbidden of [
      "Chunk",
      "Page",
      "Block",
      "ImageAsset",
      "IndexManifest",
      "IndexProjectionInfo",
      "RetrievedChunk",
      "IngestEvent",
      "AddDocumentsOptions",
      "StoredDocument",
      "Parser",
      "VectorStore",
      "ParserSource",
      "SourceRef",
      "ParseContext",
      "ParseResult",
      "VectorPayload",
      "VectorQuery",
      "VectorFilters",
      "VectorHit",
      "VectorRecord",
      "CollectionSpec",
      "VectorPointRef",
      "openRagInternal",
      "RerankClient",
    ]) {
      expect(forbidden in api, `root export must not contain ${forbidden}`).toBe(false);
    }
    const versionSource = readFileSync(path.join(root, "src/contracts/version.ts"), "utf8");
    expect(versionSource).toContain('export const CONTRACT_VERSION = "5" as const;');
  });

  it("publishes the adapters subpath for SPI types without re-exporting old modules", () => {
    const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      exports?: Record<string, { types?: string; import?: string }>;
    };
    expect(pkg.exports).toEqual({
      ".": { types: "./dist/index.d.ts", import: "./dist/index.js" },
      "./adapters": { types: "./dist/adapters.d.ts", import: "./dist/adapters.js" },
    });

    const adaptersSource = readFileSync(path.join(root, "src/adapters.ts"), "utf8");
    for (const definition of [
      "export interface Page",
      "export interface Block",
      "export interface ImageAsset",
      "export interface ParseResult",
      "export interface Parser",
      "export interface CollectionSpec",
      "export interface VectorPayload",
      "export interface VectorRecord",
      "export interface VectorFilters",
      "export interface VectorQuery",
      "export interface VectorHit",
      "export interface VectorPointRef",
      "export interface VectorStore",
    ]) {
      expect(adaptersSource).toContain(definition);
    }
    expect(adaptersSource).not.toMatch(/export\s+(?:type\s+)?\*/);
    expect(adaptersSource).not.toMatch(/export\s+(?:type\s+)?\{[^}]*\}\s+from/);
    expect(importSpecifiers(adaptersSource)).toEqual(["./contracts/documents.js"]);
  });

  it("removes old mixed/SPI modules and has no imports pointing at them", () => {
    for (const removed of [
      "src/models.ts",
      "src/ingestion/parsers/types.ts",
      "src/indexing/vectorstores/types.ts",
      "src/indexing/chunking.ts",
      "src/storage/evidence-store.ts",
    ]) {
      expect(existsSync(path.join(root, removed)), `${removed} must not exist`).toBe(false);
    }
    const files = [
      ...walk(path.join(root, "src")),
      ...walk(path.join(root, "tests")),
      ...walk(path.join(root, "scripts")),
    ].filter((file) => file.endsWith(".ts") || file.endsWith(".mjs"));
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const specifier of importSpecifiers(source)) {
        expect(
          specifier.endsWith("/models.js") || specifier === "./models.js",
          `${path.relative(root, file)} must not import old models module (${specifier})`,
        ).toBe(false);
        expect(
          specifier.endsWith("/ingestion/parsers/types.js") ||
            specifier.endsWith("/indexing/vectorstores/types.js"),
          `${path.relative(root, file)} must not import old SPI types module (${specifier})`,
        ).toBe(false);
        expect(
          /\/indexing\/chunking\.js$/.test(specifier),
          `${path.relative(root, file)} must not import old chunking module (${specifier})`,
        ).toBe(false);
        expect(
          /\/storage\/evidence-store\.js$/.test(specifier),
          `${path.relative(root, file)} must not import old evidence-store module (${specifier})`,
        ).toBe(false);
      }
    }
  });

  it("keeps public contracts type-only and isolated from runtime implementation modules", () => {
    for (const file of walk(path.join(root, "src/contracts"))) {
      const relative = path.relative(root, file);
      const source = readFileSync(file, "utf8");
      expect(source, `${relative} must not contain runtime implementation`).not.toMatch(
        /\b(?:class|function)\s+/,
      );
      for (const specifier of importSpecifiers(source)) {
        if (specifier.startsWith("./")) continue;
        expect(
          specifier === "../adapters.js" && /import type .* from "\.\.\/adapters\.js"/.test(source),
          `${relative} may only import ../adapters.js as type-only (found ${specifier})`,
        ).toBe(true);
      }
    }
  });

  it("keeps client thin by delegating status, delete targets, open runtime, and index compatibility", () => {
    const clientSource = readFileSync(path.join(root, "src/client.ts"), "utf8");
    expect(clientSource).not.toContain("performStatus");
    expect(clientSource).not.toContain("validateDeleteDocumentsTargets");
    expect(clientSource).not.toContain("indexCompatibilityIssues(");
    expect(clientSource).not.toContain("openDatabase");
    expect(clientSource).not.toContain("new EvidenceStore");
    expect(clientSource).toContain("inspectKbStatus");
    expect(clientSource).toContain("deleteDocumentsOperation");
    expect(clientSource).toContain("buildIndexCompatibilityExpectation");
    expect(clientSource).toContain("assertIndexCompatibleFor");

    const statusSource = readFileSync(path.join(root, "src/retrieval/status.ts"), "utf8");
    expect(statusSource).toContain("export async function inspectKbStatus");
    const compatSource = readFileSync(path.join(root, "src/storage/index-compat.ts"), "utf8");
    for (const helper of [
      "buildIndexCompatibilityExpectation",
      "buildIndexCompatibilityExpectationFromFields",
      "assertIndexCompatibleFor",
      "indexCompatibilityIssuesFor",
    ]) {
      expect(compatSource).toContain(helper);
    }
    const deleteTargetsSource = readFileSync(
      path.join(root, "src/ingestion/delete-targets.ts"),
      "utf8",
    );
    expect(deleteTargetsSource).toContain("export function validateDeleteDocumentsTargets");
    const deleteDocumentsSource = readFileSync(
      path.join(root, "src/ingestion/delete-documents.ts"),
      "utf8",
    );
    expect(deleteDocumentsSource).toContain("export async function deleteDocuments");
    expect(deleteDocumentsSource).toContain("validateDeleteDocumentsTargets");
    expect(deleteDocumentsSource).toContain('runExclusive("delete-documents"');
    const runtimeSource = readFileSync(path.join(root, "src/runtime/open-runtime.ts"), "utf8");
    expect(runtimeSource).toContain("export interface RagRuntime");
    expect(runtimeSource).toContain("export async function openRagRuntime");
    expect(runtimeSource).not.toContain("openRagInternal");
    expect(clientSource).toContain("export async function openRagInternal");
    expect(runtimeSource).toContain("new EvidenceStore(db)");
    expect(runtimeSource).toContain("instanceLock.release()");
  });

  it("keeps root entry free of internal/SPI type re-exports and old-path shims", () => {
    const indexSource = readFileSync(path.join(root, "src/index.ts"), "utf8");
    for (const forbidden of [
      "Chunk",
      "Page",
      "Block",
      "ImageAsset",
      "IndexManifest",
      "IndexProjectionInfo",
      "RetrievedChunk",
      "IngestEvent",
      "AddDocumentsOptions",
      "StoredDocument",
      "Parser",
      "VectorStore",
      "ParserSource",
      "SourceRef",
      "ParseContext",
      "ParseResult",
      "VectorPayload",
      "VectorQuery",
      "VectorFilters",
      "VectorHit",
      "VectorRecord",
      "CollectionSpec",
      "VectorPointRef",
      "models.js",
      "parsers/types.js",
      "vectorstores/types.js",
      "openRagInternal",
      "RerankClient",
      "ResolvedConfig",
    ]) {
      expect(
        new RegExp(`\\b${forbidden.replaceAll(".", "\\.")}\\b`).test(indexSource),
        `src/index.ts must not reference ${forbidden}`,
      ).toBe(false);
    }
    for (const expected of ["CONTRACT_VERSION", "Rag", "JobHandle", "KBStatus", "Document"]) {
      expect(indexSource).toContain(expected);
    }
  });
});
