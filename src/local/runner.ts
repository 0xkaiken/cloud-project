import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLlmProvider, type MockLlmFaultConfig } from '../adapters/llm/mock.js';
import type { LlmProvider } from '../adapters/llm/provider.js';
import { LocalMessageQueue } from '../adapters/queue/local-queue.js';
import { LocalBulletinRepository } from '../adapters/storage/local-store.js';
import { CloudWatchEmfObservability, percentile } from '../domain/observability.js';
import type { PipelineRunSummary } from '../domain/types.js';
import { runIngest } from '../handlers/ingest.js';
import { isRetryableError, processQueueMessage } from '../handlers/process.js';

export interface LocalPipelineOptions {
  feedPath?: string;
  stateDir?: string;
  confidenceThreshold?: number;
  maxReceiveCount?: number;
  faults?: MockLlmFaultConfig;
  llm?: LlmProvider;
  repository?: LocalBulletinRepository;
  queue?: LocalMessageQueue;
  resetState?: boolean;
  emitLogs?: boolean;
}

export async function runLocalPipeline(options: LocalPipelineOptions = {}): Promise<PipelineRunSummary> {
  const startedAt = new Date().toISOString();
  const runId = `local-${randomUUID().slice(0, 8)}`;
  const stateDir = options.stateDir ?? resolve(process.cwd(), '.local-state');
  const feedPath = options.feedPath ?? resolve(process.cwd(), 'data/sample-feed.json');

  const repository =
    options.repository ?? new LocalBulletinRepository(resolve(stateDir, 'bulletins.json'));
  const queue =
    options.queue ??
    new LocalMessageQueue({
      maxReceiveCount: options.maxReceiveCount ?? 3,
      filePath: resolve(stateDir, 'queue.json'),
    });

  if (options.resetState) {
    await repository.clear();
    await queue.clear();
  }

  const llm = options.llm ?? new MockLlmProvider(options.faults);
  const observability = new CloudWatchEmfObservability({
    service: 'bulletin-flow-local',
    emitToStdout: options.emitLogs ?? false,
  });

  const ingestResult = await runIngest({
    sourceUrlOrPath: feedPath,
    sourceId: 'aws-tech-bulletins',
    repository,
    queue,
    observability,
    runId,
  });

  let processedCount = 0;
  let needsReviewCount = 0;
  let retriedCount = 0;
  let dlqCount = 0;
  let totalEstimatedCostUsd = 0;
  const latencies: number[] = [];

  // Drain queue (including retries) until empty
  while (true) {
    const batch = await queue.receiveBatch(5);
    if (batch.length === 0) break;

    for (const msg of batch) {
      try {
        const result = await processQueueMessage(msg, {
          llm,
          repository,
          observability,
          confidenceThreshold: options.confidenceThreshold ?? 0.75,
        });
        await queue.ack(msg.messageId);
        latencies.push(result.latencyMs);
        totalEstimatedCostUsd += result.estimatedCostUsd;
        if (result.outcome === 'PROCESSED') processedCount += 1;
        if (result.outcome === 'NEEDS_REVIEW') needsReviewCount += 1;
      } catch (err) {
        const errorMsg = err instanceof Error ? err.message : String(err);
        const retryable = isRetryableError(err);
        const action = await queue.nack(msg.messageId, errorMsg, retryable);
        if (action === 'RETRIED') {
          retriedCount += 1;
          observability.log('WARN', 'queue.message_retried', {
            runId,
            messageId: msg.messageId,
            receiveCount: msg.receiveCount,
            error: errorMsg,
          });
        } else {
          dlqCount += 1;
          observability.log('ERROR', 'queue.moved_to_dlq', {
            runId,
            messageId: msg.messageId,
            receiveCount: msg.receiveCount,
            error: errorMsg,
          });
        }
      }
    }
  }

  const finishedAt = new Date().toISOString();
  const handled = processedCount + needsReviewCount;
  const totalAttemptedItems = handled + dlqCount;
  const successRate =
    totalAttemptedItems === 0 ? 1 : Math.round((handled / totalAttemptedItems) * 1000) / 1000;
  const avgLatencyMs =
    latencies.length === 0
      ? 0
      : Math.round((latencies.reduce((a, b) => a + b, 0) / latencies.length) * 100) / 100;

  const summary: PipelineRunSummary = {
    runId,
    startedAt,
    finishedAt,
    fetchedCount: ingestResult.fetchedCount,
    enqueuedCount: ingestResult.enqueuedCount,
    skippedDuplicateCount: ingestResult.skippedDuplicateCount,
    processedCount,
    needsReviewCount,
    retriedCount,
    dlqCount,
    totalEstimatedCostUsd: Math.round(totalEstimatedCostUsd * 1_000_000) / 1_000_000,
    avgLatencyMs,
    p95LatencyMs: percentile(latencies, 95),
    successRate,
  };

  await repository.recordRunSummary(summary);
  return summary;
}

async function runCli(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const feedIdx = process.argv.indexOf('--feed');
  const feedPath = feedIdx !== -1 ? process.argv[feedIdx + 1] : undefined;

  const faults: MockLlmFaultConfig = {
    injectTransientError: args.has('--inject-transient-error'),
    injectPoisonPill: args.has('--inject-poison-pill'),
    injectLowConfidence: args.has('--inject-low-confidence'),
    injectSchemaRepairOnce: args.has('--inject-schema-repair'),
  };

  const runTwice = args.has('--run-twice');
  const resetState = args.has('--reset') || !args.has('--keep-state');
  const jsonOutput = args.has('--json');

  const firstRun = await runLocalPipeline({
    feedPath,
    faults,
    resetState,
    emitLogs: args.has('--logs'),
  });

  const runs: PipelineRunSummary[] = [firstRun];

  if (runTwice) {
    const secondRun = await runLocalPipeline({
      feedPath,
      faults: {},
      resetState: false,
      emitLogs: args.has('--logs'),
    });
    runs.push(secondRun);
  }

  if (jsonOutput) {
    console.log(JSON.stringify(runs, null, 2));
    return;
  }

  console.log('\n=== BulletinFlow Local Pipeline Summary ===');
  for (const [idx, run] of runs.entries()) {
    console.log(`\nRun #${idx + 1} (${run.runId})`);
    console.log(`  Fetched:             ${run.fetchedCount}`);
    console.log(`  Enqueued (new):      ${run.enqueuedCount}`);
    console.log(`  Skipped duplicates:  ${run.skippedDuplicateCount}`);
    console.log(`  Auto-processed:      ${run.processedCount}`);
    console.log(`  Needs human review:  ${run.needsReviewCount}`);
    console.log(`  Transient retries:   ${run.retriedCount}`);
    console.log(`  Moved to DLQ:        ${run.dlqCount}`);
    console.log(`  Success rate:        ${(run.successRate * 100).toFixed(1)}%`);
    console.log(`  Latency avg / p95:   ${run.avgLatencyMs}ms / ${run.p95LatencyMs}ms`);
    console.log(`  Estimated LLM cost:  $${run.totalEstimatedCostUsd.toFixed(6)}`);
  }
  console.log('\nState saved to .local-state/ — run "npm run ui" to open the Ops & Review Console.\n');
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
