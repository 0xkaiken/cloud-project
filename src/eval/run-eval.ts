import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLlmProvider } from '../adapters/llm/mock.js';
import type { LlmProvider } from '../adapters/llm/provider.js';
import { LocalBulletinRepository } from '../adapters/storage/local-store.js';
import { normalizeBulletin } from '../domain/idempotency.js';
import { CloudWatchEmfObservability, percentile } from '../domain/observability.js';
import type { BulletinCategory } from '../domain/types.js';
import { processQueueMessage } from '../handlers/process.js';

export interface EvalCase {
  id: string;
  title: string;
  body: string;
  expectedCategory: BulletinCategory;
  expectedNeedsReview: boolean;
}

export interface EvalCaseResult {
  id: string;
  expectedCategory: BulletinCategory;
  actualCategory: BulletinCategory;
  expectedNeedsReview: boolean;
  actualNeedsReview: boolean;
  confidence: number;
  categoryMatch: boolean;
  reviewMatch: boolean;
  schemaValid: boolean;
  latencyMs: number;
}

export interface EvalReport {
  totalCases: number;
  categoryAccuracy: number;
  schemaPassRate: number;
  reviewPrecision: number;
  reviewRecall: number;
  reviewRoutingAccuracy: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  passed: boolean;
  results: EvalCaseResult[];
}

export async function runEvaluation(options?: {
  datasetPath?: string;
  llm?: LlmProvider;
  confidenceThreshold?: number;
  minAccuracy?: number;
}): Promise<EvalReport> {
  const datasetPath = options?.datasetPath ?? resolve(process.cwd(), 'data/eval-dataset.json');
  const raw = await readFile(datasetPath, 'utf8');
  const cases = JSON.parse(raw) as EvalCase[];

  const llm = options?.llm ?? new MockLlmProvider();
  const repository = new LocalBulletinRepository();
  const observability = new CloudWatchEmfObservability({ emitToStdout: false });
  const threshold = options?.confidenceThreshold ?? 0.75;
  const minAccuracy = options?.minAccuracy ?? 0.85;

  const results: EvalCaseResult[] = [];
  const latencies: number[] = [];

  for (const item of cases) {
    const bulletin = normalizeBulletin({
      id: item.id,
      sourceId: 'eval-suite',
      title: item.title,
      body: item.body,
      publishedAt: new Date().toISOString(),
    });

    const outcome = await processQueueMessage(
      {
        messageId: `eval-msg-${item.id}`,
        runId: 'eval-run',
        bulletin,
        receiveCount: 1,
        enqueuedAt: new Date().toISOString(),
        availableAt: new Date().toISOString(),
      },
      { llm, repository, observability, confidenceThreshold: threshold },
    );

    const record = outcome.record!;
    const actualNeedsReview = record.status === 'NEEDS_REVIEW';
    const schemaValid = record.reviewReason !== 'SCHEMA_VALIDATION_FAILED';
    latencies.push(outcome.latencyMs);

    results.push({
      id: item.id,
      expectedCategory: item.expectedCategory,
      actualCategory: record.classification.category,
      expectedNeedsReview: item.expectedNeedsReview,
      actualNeedsReview,
      confidence: record.classification.confidence,
      categoryMatch: record.classification.category === item.expectedCategory,
      reviewMatch: actualNeedsReview === item.expectedNeedsReview,
      schemaValid,
      latencyMs: outcome.latencyMs,
    });
  }

  const total = results.length;
  const categoryCorrect = results.filter((r) => r.categoryMatch).length;
  const schemaPassed = results.filter((r) => r.schemaValid).length;
  const reviewCorrect = results.filter((r) => r.reviewMatch).length;

  const tp = results.filter((r) => r.expectedNeedsReview && r.actualNeedsReview).length;
  const fp = results.filter((r) => !r.expectedNeedsReview && r.actualNeedsReview).length;
  const fn = results.filter((r) => r.expectedNeedsReview && !r.actualNeedsReview).length;

  const categoryAccuracy = total === 0 ? 0 : categoryCorrect / total;
  const schemaPassRate = total === 0 ? 0 : schemaPassed / total;
  const reviewPrecision = tp + fp === 0 ? 1 : tp / (tp + fp);
  const reviewRecall = tp + fn === 0 ? 1 : tp / (tp + fn);
  const reviewRoutingAccuracy = total === 0 ? 0 : reviewCorrect / total;

  return {
    totalCases: total,
    categoryAccuracy: Math.round(categoryAccuracy * 1000) / 1000,
    schemaPassRate: Math.round(schemaPassRate * 1000) / 1000,
    reviewPrecision: Math.round(reviewPrecision * 1000) / 1000,
    reviewRecall: Math.round(reviewRecall * 1000) / 1000,
    reviewRoutingAccuracy: Math.round(reviewRoutingAccuracy * 1000) / 1000,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    passed: categoryAccuracy >= minAccuracy && schemaPassRate === 1,
    results,
  };
}

async function runCli(): Promise<void> {
  const report = await runEvaluation();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('\n=== BulletinFlow AI Evaluation Scorecard ===');
    console.log(`  Cases evaluated:         ${report.totalCases}`);
    console.log(`  Category accuracy:       ${(report.categoryAccuracy * 100).toFixed(1)}%`);
    console.log(`  Schema compliance rate:  ${(report.schemaPassRate * 100).toFixed(1)}%`);
    console.log(`  Review routing accuracy: ${(report.reviewRoutingAccuracy * 100).toFixed(1)}%`);
    console.log(`  Review precision/recall: ${(report.reviewPrecision * 100).toFixed(1)}% / ${(report.reviewRecall * 100).toFixed(1)}%`);
    console.log(`  Latency p50 / p95:       ${report.p50LatencyMs}ms / ${report.p95LatencyMs}ms`);
    console.log(`  Quality gate:            ${report.passed ? 'PASS' : 'FAIL'}\n`);

    const misses = report.results.filter((r) => !r.categoryMatch || !r.reviewMatch);
    if (misses.length > 0) {
      console.log('Mismatches:');
      for (const m of misses) {
        console.log(
          `  - ${m.id}: expected (${m.expectedCategory}, review=${m.expectedNeedsReview}) got (${m.actualCategory}, review=${m.actualNeedsReview}, conf=${m.confidence})`,
        );
      }
    }
  }

  if (!report.passed) {
    process.exit(1);
  }
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
