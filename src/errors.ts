interface AyakaRagErrorOptions {
  code?: string;
  cause?: unknown;
}

export class AyakaRagError extends Error {
  readonly code: string;

  constructor(message: string, options: AyakaRagErrorOptions = {}) {
    super(message, { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code ?? "ayaka_error";
  }
}

export class ConfigError extends AyakaRagError {
  constructor(message: string, options: AyakaRagErrorOptions = {}) {
    super(message, { code: options.code ?? "invalid_config", cause: options.cause });
  }
}

export class InvalidArgumentError extends AyakaRagError {
  constructor(message: string, options: AyakaRagErrorOptions = {}) {
    super(message, { code: options.code ?? "invalid_argument", cause: options.cause });
  }
}

export class IndexNotReadyError extends AyakaRagError {
  constructor(message: string, options: AyakaRagErrorOptions = {}) {
    super(message, { code: options.code ?? "index_not_ready", cause: options.cause });
  }
}

export class StorageError extends AyakaRagError {
  constructor(message: string, options: AyakaRagErrorOptions = {}) {
    super(message, { code: options.code ?? "sqlite_error", cause: options.cause });
  }
}

interface RetryableErrorOptions extends AyakaRagErrorOptions {
  retryable?: boolean;
  status?: number;
}

export class ParserError extends AyakaRagError {
  readonly retryable: boolean;
  readonly status?: number;

  constructor(message: string, options: RetryableErrorOptions = {}) {
    super(message, { code: options.code ?? "parse_failed", cause: options.cause });
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}

export class EmbeddingError extends AyakaRagError {
  readonly retryable: boolean;
  readonly status?: number;

  constructor(message: string, options: RetryableErrorOptions = {}) {
    super(message, { code: options.code ?? "embedding_error", cause: options.cause });
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}

export class VectorStoreError extends AyakaRagError {
  readonly retryable: boolean;
  readonly status?: number;

  constructor(message: string, options: RetryableErrorOptions = {}) {
    super(message, { code: options.code ?? "vector_store_error", cause: options.cause });
    this.retryable = options.retryable ?? false;
    this.status = options.status;
  }
}

export class RerankError extends AyakaRagError {
  readonly retryable: boolean;
  readonly status?: number;
  readonly attempts?: number;

  constructor(message: string, options: RetryableErrorOptions & { attempts?: number } = {}) {
    super(message, { code: options.code ?? "rerank_error", cause: options.cause });
    this.retryable = options.retryable ?? false;
    this.status = options.status;
    this.attempts = options.attempts;
  }
}

export class JobError extends AyakaRagError {
  readonly retryable: boolean;
  readonly jobId?: string;
  readonly attemptsMade?: number;

  constructor(
    message: string,
    options: AyakaRagErrorOptions & {
      retryable?: boolean;
      jobId?: string;
      attemptsMade?: number;
    } = {},
  ) {
    super(message, { code: options.code ?? "queue_error", cause: options.cause });
    this.retryable = options.retryable ?? false;
    this.jobId = options.jobId;
    this.attemptsMade = options.attemptsMade;
  }
}

interface IngestLockOwnerInfo {
  pid?: number;
  hostname?: string;
  owner?: string;
  acquiredAt?: string;
}

export class RagLockedError extends AyakaRagError {
  readonly owner?: IngestLockOwnerInfo;

  constructor(
    message: string,
    options: AyakaRagErrorOptions & { owner?: IngestLockOwnerInfo } = {},
  ) {
    super(message, { code: options.code ?? "rag_locked", cause: options.cause });
    this.owner = options.owner;
  }
}

export class IngestLockedError extends AyakaRagError {
  readonly retryable: boolean;
  readonly owner?: IngestLockOwnerInfo;

  constructor(
    message: string,
    options: AyakaRagErrorOptions & {
      retryable?: boolean;
      owner?: IngestLockOwnerInfo;
    } = {},
  ) {
    super(message, { code: options.code ?? "ingest_locked", cause: options.cause });
    this.retryable = options.retryable ?? true;
    this.owner = options.owner;
  }
}

export class IngestCancelledError extends AyakaRagError {
  readonly retryable: boolean;

  constructor(message: string, options: AyakaRagErrorOptions & { retryable?: boolean } = {}) {
    super(message, { code: options.code ?? "cancelled", cause: options.cause });
    this.retryable = options.retryable ?? false;
  }
}
