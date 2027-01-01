export { Rag } from "./client.js";
export type {
  EmbeddingConfigInput,
  LanguageCode,
  MineruConfigInput,
  QdrantConfigInput,
  RagConfig,
  RagDependencies,
  RerankConfigInput,
} from "./contracts/config.js";
export type {
  DeleteDocumentsResult,
  DeleteDocumentsTargets,
  Document,
  IndexRepairReport,
  MediaAsset,
  MetadataValue,
  SubmitDocumentInput,
  Table,
  TableCell,
  UserMetadata,
} from "./contracts/documents.js";
export type {
  IngestErrorInfo,
  IngestItemReport,
  IngestReport,
  IngestStage,
  JobCancelOutcome,
  JobProgress,
  JobRetryOutcome,
  JobSnapshot,
  JobState,
  SubmitDocumentsOptions,
  WaitForJobOptions,
} from "./contracts/jobs.js";
export type {
  ChunkType,
  Citation,
  CitationLocator,
  CitationSource,
  EvidenceItem,
  EvidenceRelation,
  EvidenceScores,
  MediaReference,
  SearchFilters,
  SearchOptions,
  SearchResult,
  SearchTraceEvent,
  SearchTraceStage,
} from "./contracts/retrieval.js";
export type {
  KBCounts,
  KBStatus,
  KBStatusIssue,
  KBStatusIssueCode,
} from "./contracts/status.js";
export { CONTRACT_VERSION } from "./contracts/version.js";
export {
  AyakaRagError,
  ConfigError,
  EmbeddingError,
  IndexNotReadyError,
  IngestCancelledError,
  IngestLockedError,
  InvalidArgumentError,
  JobError,
  ParserError,
  RagLockedError,
  RerankError,
  StorageError,
  VectorStoreError,
} from "./errors.js";
export { JobHandle } from "./queue/job-handle.js";
