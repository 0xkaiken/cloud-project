import { randomUUID } from 'node:crypto';
import type { ScheduledEvent } from 'aws-lambda';
import { fetchBulletinsFromSource } from '../adapters/feed.js';
import type { MessageQueue } from '../adapters/queue/queue.js';
import { SqsMessageQueue } from '../adapters/queue/sqs.js';
import { DynamoDbBulletinRepository } from '../adapters/storage/dynamodb.js';
import type { BulletinRepository } from '../adapters/storage/repository.js';
import { normalizeBulletin } from '../domain/idempotency.js';
import { CloudWatchEmfObservability, type ObservabilitySink } from '../domain/observability.js';

export interface IngestDependencies {
  sourceUrlOrPath: string;
  sourceId?: string;
  allowedHosts?: string[];
  repository: BulletinRepository;
  queue: MessageQueue;
  observability: ObservabilitySink;
  runId?: string;
}

export interface IngestResult {
  runId: string;
  fetchedCount: number;
  enqueuedCount: number;
  skippedDuplicateCount: number;
}

export async function runIngest(deps: IngestDependencies): Promise<IngestResult> {
  const runId = deps.runId ?? `run-${randomUUID().slice(0, 8)}`;
  const start = Date.now();

  deps.observability.log('INFO', 'ingest.started', {
    runId,
    source: deps.sourceUrlOrPath,
  });

  const rawBulletins = await fetchBulletinsFromSource({
    sourceUrlOrPath: deps.sourceUrlOrPath,
    sourceId: deps.sourceId,
    allowedHosts: deps.allowedHosts,
  });

  let enqueuedCount = 0;
  let skippedDuplicateCount = 0;
  const seenKeysInBatch = new Set<string>();
  const seenHashesInBatch = new Set<string>();

  for (const raw of rawBulletins) {
    const normalized = normalizeBulletin(raw);

    if (
      seenKeysInBatch.has(normalized.idempotencyKey) ||
      seenHashesInBatch.has(normalized.contentHash)
    ) {
      skippedDuplicateCount += 1;
      deps.observability.log('INFO', 'ingest.duplicate_in_batch', {
        runId,
        idempotencyKey: normalized.idempotencyKey,
        externalId: normalized.externalId,
      });
      continue;
    }

    const alreadyStored = await deps.repository.exists(
      normalized.idempotencyKey,
      normalized.contentHash,
    );
    if (alreadyStored) {
      skippedDuplicateCount += 1;
      deps.observability.log('INFO', 'ingest.duplicate_already_stored', {
        runId,
        idempotencyKey: normalized.idempotencyKey,
        externalId: normalized.externalId,
      });
      continue;
    }

    seenKeysInBatch.add(normalized.idempotencyKey);
    seenHashesInBatch.add(normalized.contentHash);

    await deps.queue.enqueue(normalized, runId);
    enqueuedCount += 1;
  }

  const latencyMs = Date.now() - start;
  deps.observability.metric('ItemsFetched', rawBulletins.length, 'Count', { Stage: 'Ingest' }, runId);
  deps.observability.metric('ItemsEnqueued', enqueuedCount, 'Count', { Stage: 'Ingest' }, runId);
  deps.observability.metric(
    'ItemsSkippedDuplicate',
    skippedDuplicateCount,
    'Count',
    { Stage: 'Ingest' },
    runId,
  );
  deps.observability.metric('IngestLatencyMs', latencyMs, 'Milliseconds', { Stage: 'Ingest' }, runId);

  deps.observability.log('INFO', 'ingest.completed', {
    runId,
    fetchedCount: rawBulletins.length,
    enqueuedCount,
    skippedDuplicateCount,
    latencyMs,
  });

  return {
    runId,
    fetchedCount: rawBulletins.length,
    enqueuedCount,
    skippedDuplicateCount,
  };
}

// AWS Lambda entrypoint triggered by EventBridge Scheduler
export async function handler(event: Partial<ScheduledEvent>): Promise<IngestResult> {
  const sourceUrl = process.env.FEED_SOURCE_URL;
  const tableName = process.env.TABLE_NAME;
  const queueUrl = process.env.QUEUE_URL;

  if (!sourceUrl || !tableName || !queueUrl) {
    throw new Error('Missing required environment variables: FEED_SOURCE_URL, TABLE_NAME, QUEUE_URL');
  }

  const allowedHosts = process.env.ALLOWED_FEED_HOSTS
    ? process.env.ALLOWED_FEED_HOSTS.split(',').map((h) => h.trim()).filter(Boolean)
    : undefined;

  return runIngest({
    sourceUrlOrPath: sourceUrl,
    sourceId: process.env.FEED_SOURCE_ID ?? 'aws-tech-feed',
    allowedHosts,
    repository: new DynamoDbBulletinRepository({ tableName }),
    queue: new SqsMessageQueue({ queueUrl }),
    observability: new CloudWatchEmfObservability({ service: 'bulletin-ingest' }),
    runId: event.id ? `eb-${event.id.slice(0, 12)}` : undefined,
  });
}
