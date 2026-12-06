import type {
  BulletinCategory,
  BulletinRecord,
  PipelineRunSummary,
  RecordStatus,
  ReviewAction,
} from '../../domain/types.js';

export interface ListBulletinsFilter {
  status?: RecordStatus;
  category?: BulletinCategory;
  search?: string;
}

export interface PutIfAbsentResult {
  inserted: boolean;
  reason?: 'DUPLICATE_KEY' | 'DUPLICATE_CONTENT';
}

export interface BulletinRepository {
  exists(idempotencyKey: string, contentHash?: string): Promise<boolean>;
  putIfAbsent(record: BulletinRecord): Promise<PutIfAbsentResult>;
  getByIdempotencyKey(idempotencyKey: string): Promise<BulletinRecord | null>;
  list(filter?: ListBulletinsFilter): Promise<BulletinRecord[]>;
  applyReview(idempotencyKey: string, review: ReviewAction): Promise<BulletinRecord | null>;
  recordRunSummary(summary: PipelineRunSummary): Promise<void>;
  listRunSummaries(limit?: number): Promise<PipelineRunSummary[]>;
  clear(): Promise<void>;
}
