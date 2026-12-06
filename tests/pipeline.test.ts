import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MockLlmProvider } from '../src/adapters/llm/mock.js';
import { LocalMessageQueue } from '../src/adapters/queue/local-queue.js';
import { LocalBulletinRepository } from '../src/adapters/storage/local-store.js';
import { normalizeBulletin } from '../src/domain/idempotency.js';
import { CloudWatchEmfObservability } from '../src/domain/observability.js';
import { processQueueMessage } from '../src/handlers/process.js';
import { runLocalPipeline } from '../src/local/runner.js';

const SAMPLE_FEED = resolve(process.cwd(), 'data/sample-feed.json');

describe('end-to-end pipeline reliability', () => {
  it('processes normal bulletins, deduplicates repeats, and routes ambiguous items to NEEDS_REVIEW', async () => {
    const repository = new LocalBulletinRepository();
    const queue = new LocalMessageQueue({ maxReceiveCount: 3 });

    const run1 = await runLocalPipeline({
      feedPath: SAMPLE_FEED,
      repository,
      queue,
      faults: { injectLowConfidence: true },
    });

    expect(run1.fetchedCount).toBe(10);
    expect(run1.skippedDuplicateCount).toBe(1);
    expect(run1.enqueuedCount).toBe(9);
    expect(run1.processedCount).toBeGreaterThanOrEqual(7);
    expect(run1.needsReviewCount).toBeGreaterThanOrEqual(1);
    expect(run1.dlqCount).toBe(0);

    // Second run with the same feed must produce zero new outputs
    const run2 = await runLocalPipeline({
      feedPath: SAMPLE_FEED,
      repository,
      queue,
      faults: {},
    });

    expect(run2.enqueuedCount).toBe(0);
    expect(run2.skippedDuplicateCount).toBe(10);
    expect(run2.processedCount).toBe(0);
  });

  it('retries transient errors and isolates poison pills into the DLQ', async () => {
    const repository = new LocalBulletinRepository();
    const queue = new LocalMessageQueue({ maxReceiveCount: 3 });

    const summary = await runLocalPipeline({
      feedPath: SAMPLE_FEED,
      repository,
      queue,
      faults: {
        injectTransientError: true,
        injectPoisonPill: true,
        injectLowConfidence: true,
      },
    });

    expect(summary.retriedCount).toBeGreaterThanOrEqual(1);
    expect(summary.dlqCount).toBe(1);

    const dlqItems = await queue.listDlq();
    expect(dlqItems).toHaveLength(1);
    expect(dlqItems[0].bulletin.externalId).toBe('aws-2026-009');

    // Replay the DLQ message without poison fault -> recovers cleanly
    const replayed = await queue.replayDlqMessage(dlqItems[0].messageId, 'replay-test');
    expect(replayed).not.toBeNull();
    expect(await queue.listDlq()).toHaveLength(0);
  });

  it('recovers from malformed LLM JSON via automatic schema-repair retry', async () => {
    const repository = new LocalBulletinRepository();
    const observability = new CloudWatchEmfObservability({ emitToStdout: false });
    const llm = new MockLlmProvider({ injectSchemaRepairOnce: true });

    const bulletin = normalizeBulletin({
      id: 'repair-001',
      sourceId: 'unit-test',
      title: 'Security Advisory CVE-2026-7777',
      body: 'Critical vulnerability in gateway TLS handling. Patch immediately.',
      publishedAt: '2026-12-06T00:00:00Z',
    });

    const result = await processQueueMessage(
      {
        messageId: 'msg-repair-1',
        runId: 'run-repair',
        bulletin,
        receiveCount: 1,
        enqueuedAt: new Date().toISOString(),
        availableAt: new Date().toISOString(),
      },
      { llm, repository, observability },
    );

    expect(result.outcome).toBe('PROCESSED');
    expect(result.record?.model.schemaRepairAttempted).toBe(true);
    expect(result.record?.classification.category).toBe('security_advisory');
  });

  it('supports human-in-the-loop review decisions and category overrides', async () => {
    const repository = new LocalBulletinRepository();
    const queue = new LocalMessageQueue();

    await runLocalPipeline({
      feedPath: SAMPLE_FEED,
      repository,
      queue,
      faults: { injectLowConfidence: true },
    });

    const reviewItems = await repository.list({ status: 'NEEDS_REVIEW' });
    expect(reviewItems.length).toBeGreaterThanOrEqual(1);

    const target = reviewItems[0];
    const updated = await repository.applyReview(target.idempotencyKey, {
      decision: 'APPROVED',
      overrideCategory: 'developer_guide',
      reviewerNote: 'Verified as community engineering guide.',
      reviewedAt: new Date().toISOString(),
    });

    expect(updated?.status).toBe('APPROVED');
    expect(updated?.review?.overrideCategory).toBe('developer_guide');
  });
});
