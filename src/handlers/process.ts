import type { SQSBatchItemFailure, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { BedrockLlmProvider } from '../adapters/llm/bedrock.js';
import { MockLlmProvider } from '../adapters/llm/mock.js';
import {
  PermanentLlmError,
  TransientLlmError,
  type LlmProvider,
  type LlmRawResponse,
} from '../adapters/llm/provider.js';
import { DynamoDbBulletinRepository } from '../adapters/storage/dynamodb.js';
import type { BulletinRepository } from '../adapters/storage/repository.js';
import { CloudWatchEmfObservability, type ObservabilitySink } from '../domain/observability.js';
import { ClassificationOutputSchema } from '../domain/schemas.js';
import type {
  BulletinRecord,
  ClassificationOutput,
  NormalizedBulletin,
  QueueMessage,
  RecordStatus,
  ReviewReason,
} from '../domain/types.js';

export interface ProcessDependencies {
  llm: LlmProvider;
  repository: BulletinRepository;
  observability: ObservabilitySink;
  confidenceThreshold?: number;
}

export interface ProcessOutcome {
  outcome: 'PROCESSED' | 'NEEDS_REVIEW' | 'SKIPPED_DUPLICATE';
  record?: BulletinRecord;
  latencyMs: number;
  estimatedCostUsd: number;
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  return trimmed;
}

function parseClassificationJson(
  rawText: string,
): { ok: true; data: ClassificationOutput } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(stripCodeFences(rawText)) as unknown;
    const validated = ClassificationOutputSchema.safeParse(parsed);
    if (!validated.success) {
      return {
        ok: false,
        error: validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      };
    }
    return { ok: true, data: validated.data };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON' };
  }
}

export async function processQueueMessage(
  msg: QueueMessage,
  deps: ProcessDependencies,
): Promise<ProcessOutcome> {
  const start = Date.now();
  const threshold = deps.confidenceThreshold ?? 0.75;
  const { bulletin, runId } = msg;

  // Early idempotency guard: avoid duplicate LLM billing on SQS redelivery
  if (await deps.repository.exists(bulletin.idempotencyKey, bulletin.contentHash)) {
    deps.observability.log('INFO', 'process.skipped_duplicate', {
      runId,
      idempotencyKey: bulletin.idempotencyKey,
      receiveCount: msg.receiveCount,
    });
    deps.observability.metric('ItemsSkippedDuplicate', 1, 'Count', { Stage: 'Process' }, runId);
    return { outcome: 'SKIPPED_DUPLICATE', latencyMs: Date.now() - start, estimatedCostUsd: 0 };
  }

  let llmResponse: LlmRawResponse = await deps.llm.classifyAndSummarize(bulletin, {
    attempt: msg.receiveCount,
  });

  let parsed = parseClassificationJson(llmResponse.rawJsonText);
  let schemaRepairAttempted = false;
  let totalInputTokens = llmResponse.inputTokens;
  let totalOutputTokens = llmResponse.outputTokens;
  let totalCostUsd = llmResponse.estimatedCostUsd;

  if (!parsed.ok) {
    schemaRepairAttempted = true;
    deps.observability.log('WARN', 'process.schema_repair_retry', {
      runId,
      idempotencyKey: bulletin.idempotencyKey,
      validationError: parsed.error,
    });
    llmResponse = await deps.llm.classifyAndSummarize(bulletin, {
      attempt: msg.receiveCount,
      repairPrompt: parsed.error,
    });
    totalInputTokens += llmResponse.inputTokens;
    totalOutputTokens += llmResponse.outputTokens;
    totalCostUsd += llmResponse.estimatedCostUsd;
    parsed = parseClassificationJson(llmResponse.rawJsonText);
  }

  let status: RecordStatus = 'PROCESSED';
  let reviewReason: ReviewReason | undefined;
  let classification: ClassificationOutput;

  if (!parsed.ok) {
    status = 'NEEDS_REVIEW';
    reviewReason = 'SCHEMA_VALIDATION_FAILED';
    classification = {
      category: 'unclassified',
      confidence: 0,
      summary: bulletin.title.slice(0, 200),
      keyTakeaways: ['Model response failed schema validation after repair attempt.'],
      tags: ['schema-failure', 'needs-review'],
      reasoning: `Validation error: ${parsed.error.slice(0, 300)}`,
    };
  } else {
    classification = parsed.data;
    if (classification.category === 'unclassified') {
      status = 'NEEDS_REVIEW';
      reviewReason = 'UNCLASSIFIED';
    } else if (classification.confidence < threshold) {
      status = 'NEEDS_REVIEW';
      reviewReason = 'LOW_CONFIDENCE';
    }
  }

  const latencyMs = Date.now() - start;
  const record: BulletinRecord = {
    idempotencyKey: bulletin.idempotencyKey,
    contentHash: bulletin.contentHash,
    externalId: bulletin.externalId,
    sourceId: bulletin.sourceId,
    title: bulletin.title,
    body: bulletin.body,
    url: bulletin.url,
    publishedAt: bulletin.publishedAt,
    ingestedAt: bulletin.ingestedAt,
    processedAt: new Date().toISOString(),
    status,
    reviewReason,
    classification,
    model: {
      provider: llmResponse.provider,
      modelId: llmResponse.modelId,
      promptVersion: llmResponse.promptVersion,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      estimatedCostUsd: Math.round(totalCostUsd * 1_000_000) / 1_000_000,
      latencyMs,
      schemaRepairAttempted,
    },
    attempts: msg.receiveCount,
    runId,
  };

  const writeResult = await deps.repository.putIfAbsent(record);
  if (!writeResult.inserted) {
    deps.observability.log('INFO', 'process.conditional_write_deduped', {
      runId,
      idempotencyKey: bulletin.idempotencyKey,
      reason: writeResult.reason,
    });
    return {
      outcome: 'SKIPPED_DUPLICATE',
      latencyMs,
      estimatedCostUsd: record.model.estimatedCostUsd,
    };
  }

  if (msg.receiveCount > 1) {
    deps.observability.metric('RetryCount', msg.receiveCount - 1, 'Count', { Stage: 'Process' }, runId);
  }
  deps.observability.metric(
    status === 'NEEDS_REVIEW' ? 'ItemsNeedsReview' : 'ItemsProcessed',
    1,
    'Count',
    { Stage: 'Process', Category: classification.category },
    runId,
  );
  deps.observability.metric('ProcessingLatencyMs', latencyMs, 'Milliseconds', { Stage: 'Process' }, runId);
  deps.observability.metric(
    'EstimatedCostUsd',
    record.model.estimatedCostUsd,
    'None',
    { Stage: 'Process', Provider: llmResponse.provider },
    runId,
  );

  deps.observability.log('INFO', 'process.completed', {
    runId,
    idempotencyKey: bulletin.idempotencyKey,
    status,
    reviewReason,
    category: classification.category,
    confidence: classification.confidence,
    attempts: msg.receiveCount,
    latencyMs,
  });

  return {
    outcome: status,
    record,
    latencyMs,
    estimatedCostUsd: record.model.estimatedCostUsd,
  };
}

export function isRetryableError(err: unknown): boolean {
  if (err instanceof PermanentLlmError) return false;
  if (err instanceof TransientLlmError) return true;
  return true;
}

// AWS Lambda SQS entrypoint with partial batch failure reporting
export async function handler(event: SQSEvent): Promise<SQSBatchResponse> {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) {
    throw new Error('Missing required environment variable: TABLE_NAME');
  }

  const providerName = process.env.LLM_PROVIDER ?? 'bedrock';
  const llm: LlmProvider =
    providerName === 'mock'
      ? new MockLlmProvider()
      : new BedrockLlmProvider({ modelId: process.env.BEDROCK_MODEL_ID });

  const confidenceThreshold = Number(process.env.CONFIDENCE_THRESHOLD ?? '0.75');
  const repository = new DynamoDbBulletinRepository({ tableName });
  const observability = new CloudWatchEmfObservability({ service: 'bulletin-processor' });

  const batchItemFailures: SQSBatchItemFailure[] = [];

  for (const sqsRecord of event.Records) {
    try {
      const payload = JSON.parse(sqsRecord.body) as {
        runId: string;
        bulletin: NormalizedBulletin;
      };
      const receiveCount = Number(sqsRecord.attributes?.ApproximateReceiveCount ?? '1');

      await processQueueMessage(
        {
          messageId: sqsRecord.messageId,
          runId: payload.runId ?? 'sqs-event',
          bulletin: payload.bulletin,
          receiveCount,
          enqueuedAt: new Date().toISOString(),
          availableAt: new Date().toISOString(),
        },
        { llm, repository, observability, confidenceThreshold },
      );
    } catch (err) {
      observability.log('ERROR', 'process.failed', {
        messageId: sqsRecord.messageId,
        error: err instanceof Error ? err.message : String(err),
      });
      observability.metric('ItemsFailed', 1, 'Count', { Stage: 'Process' }, 'sqs-event');
      batchItemFailures.push({ itemIdentifier: sqsRecord.messageId });
    }
  }

  return { batchItemFailures };
}
