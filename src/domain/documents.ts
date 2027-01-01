import type { Document } from "../contracts/documents.js";

export interface StoredDocument extends Document {
  parserFingerprint: string | null;
  normalizerVersion: string | null;
  metadata: Record<string, unknown>;
}
