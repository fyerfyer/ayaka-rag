import type { VectorStore } from "../adapters.js";
import type { ResolvedConfig } from "../config/index.js";
import type { DeleteDocumentsResult, DeleteDocumentsTargets } from "../contracts/documents.js";
import type { StoredDocument } from "../domain/documents.js";
import { StorageError, VectorStoreError } from "../errors.js";
import { errorMessage } from "../logging.js";
import type { ArtifactStore } from "../storage/artifacts.js";
import type { EvidenceStore } from "../storage/evidence/index.js";
import { IngestWriteLock } from "../storage/write-lock.js";
import { validateDeleteDocumentsTargets } from "./delete-targets.js";

export interface DeleteDocumentsContext {
  resolved: ResolvedConfig;
  store: EvidenceStore;
  vectorStore: VectorStore;
  artifacts: ArtifactStore;
}

export async function deleteDocuments(
  deps: DeleteDocumentsContext,
  targets: DeleteDocumentsTargets,
  trackOperation: <T>(operation: Promise<T>) => Promise<T>,
): Promise<DeleteDocumentsResult> {
  const normalized = validateDeleteDocumentsTargets(targets);
  const lock = new IngestWriteLock(deps.resolved.dataDir);
  return await trackOperation(
    lock.runExclusive("delete-documents", async () => {
      const { store, vectorStore, artifacts } = deps;
      const found: StoredDocument[] = [];
      const foundIds = new Set<string>();
      const missing: DeleteDocumentsResult["missing"] = [];
      const addFound = (document: StoredDocument): void => {
        if (foundIds.has(document.id)) return;
        foundIds.add(document.id);
        found.push(document);
      };
      if (normalized.documentIds.length > 0) {
        const documentsById = new Map(
          store
            .getDocumentsByIds(normalized.documentIds)
            .map((document) => [document.id, document]),
        );
        for (const documentId of normalized.documentIds) {
          const document = documentsById.get(documentId);
          if (document === undefined) {
            missing.push({ kind: "documentId", value: documentId });
          } else {
            addFound(document);
          }
        }
      }
      if (normalized.paths.length > 0) {
        const documentsByPath = new Map<string, StoredDocument[]>();
        for (const document of store.getDocumentsBySourcePaths(normalized.paths)) {
          const group = documentsByPath.get(document.sourcePath);
          if (group === undefined) {
            documentsByPath.set(document.sourcePath, [document]);
          } else {
            group.push(document);
          }
        }
        for (const sourcePath of normalized.paths) {
          const documents = documentsByPath.get(sourcePath) ?? [];
          if (documents.length === 0) {
            missing.push({ kind: "path", value: sourcePath });
          } else {
            for (const document of documents) addFound(document);
          }
        }
      }
      if (found.length === 0) {
        return { deleted: [], missing };
      }
      const result = store.deleteDocuments(found.map((document) => document.id));
      let firstError: unknown;
      try {
        if (result.vectorRefs.length > 0) {
          await vectorStore.delete(result.vectorRefs);
        }
      } catch (error) {
        firstError = new VectorStoreError(
          `Failed to delete vector points for deleted documents: ${errorMessage(error)}`,
          { code: "cleanup_failed", retryable: false, cause: error },
        );
      }
      for (const document of result.deleted) {
        try {
          artifacts.removeDocumentArtifacts(document.id);
        } catch (error) {
          if (firstError === undefined) {
            firstError =
              error instanceof StorageError
                ? error
                : new StorageError(
                    `Failed to remove artifacts for document ${document.id}: ${errorMessage(error)}`,
                    { code: "artifact_error", cause: error },
                  );
          }
        }
      }
      if (firstError !== undefined) throw firstError;
      return {
        deleted: result.deleted.map((document) => ({
          documentId: document.id,
          sourcePath: document.sourcePath,
          version: document.version,
        })),
        missing,
      };
    }),
  );
}
