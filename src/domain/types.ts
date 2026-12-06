export const BULLETIN_CATEGORIES = [
  'product_update',
  'security_advisory',
  'deprecation_breaking',
  'pricing_billing',
  'incident_maintenance',
  'developer_guide',
  'unclassified',
] as const;

export type BulletinCategory = (typeof BULLETIN_CATEGORIES)[number];

export type RecordStatus = 'PROCESSED' | 'NEEDS_REVIEW' | 'APPROVED' | 'REJECTED';

export type ReviewReason =
  | 'LOW_CONFIDENCE'
  | 'UNCLASSIFIED'
  | 'SCHEMA_VALIDATION_FAILED';

export interface RawBulletin {
  id: string;
  sourceId: string;
  title: string;
  body: string;
  url?: string;
  publishedAt: string;
  rawMetadata?: Record<string, unknown>;
}

export interface NormalizedBulletin {
  idempotencyKey: string;
  contentHash: string;
  externalId: string;
  sourceId: string;
  title: string;
  body: string;
  url?: string;
  publishedAt: string;
  ingestedAt: string;
}

export interface ClassificationOutput {
  category: BulletinCategory;
  confidence: number;
  summary: string;
  keyTakeaways: string[];
  tags: string[];
  reasoning: string;
}

export interface ModelExecutionMetadata {
  provider: string;
  modelId: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  schemaRepairAttempted: boolean;
}

export interface ReviewAction {
  decision: 'APPROVED' | 'REJECTED';
  overrideCategory?: BulletinCategory;
  reviewerNote?: string;
  reviewedAt: string;
}

export interface BulletinRecord {
  idempotencyKey: string;
  contentHash: string;
  externalId: string;
  sourceId: string;
  title: string;
  body: string;
  url?: string;
  publishedAt: string;
  ingestedAt: string;
  processedAt: string;
  status: RecordStatus;
  reviewReason?: ReviewReason;
  classification: ClassificationOutput;
  model: ModelExecutionMetadata;
  attempts: number;
  runId: string;
  review?: ReviewAction;
}

export interface QueueMessage {
  messageId: string;
  runId: string;
  bulletin: NormalizedBulletin;
  receiveCount: number;
  enqueuedAt: string;
  availableAt: string;
  lastError?: string;
}

export interface DlqMessage extends QueueMessage {
  failedAt: string;
  failureReason: string;
}

export interface PipelineRunSummary {
  runId: string;
  startedAt: string;
  finishedAt: string;
  fetchedCount: number;
  enqueuedCount: number;
  skippedDuplicateCount: number;
  processedCount: number;
  needsReviewCount: number;
  retriedCount: number;
  dlqCount: number;
  totalEstimatedCostUsd: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
  successRate: number;
}

export interface MetricSample {
  timestamp: string;
  runId: string;
  metricName: string;
  value: number;
  unit: 'Count' | 'Milliseconds' | 'None';
  dimensions: Record<string, string>;
}
