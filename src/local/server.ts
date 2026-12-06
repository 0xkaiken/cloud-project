import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLlmProvider } from '../adapters/llm/mock.js';
import { LocalMessageQueue } from '../adapters/queue/local-queue.js';
import { LocalBulletinRepository } from '../adapters/storage/local-store.js';
import { CloudWatchEmfObservability } from '../domain/observability.js';
import { ReviewDecisionSchema } from '../domain/schemas.js';
import { processQueueMessage } from '../handlers/process.js';
import { runEvaluation } from '../eval/run-eval.js';
import { runLocalPipeline } from './runner.js';

const STATE_DIR = resolve(process.cwd(), '.local-state');
const WEB_INDEX = resolve(process.cwd(), 'web/index.html');

function createStorage() {
  return {
    repository: new LocalBulletinRepository(resolve(STATE_DIR, 'bulletins.json')),
    queue: new LocalMessageQueue({ maxReceiveCount: 3, filePath: resolve(STATE_DIR, 'queue.json') }),
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

export function createOpsServer() {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await readFile(WEB_INDEX, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (method === 'GET' && pathname === '/api/state') {
        const { repository, queue } = createStorage();
        const bulletins = await repository.list();
        const dlq = await queue.listDlq();
        const runs = await repository.listRunSummaries(20);

        const stats = {
          totalBulletins: bulletins.length,
          processedCount: bulletins.filter((b) => b.status === 'PROCESSED').length,
          needsReviewCount: bulletins.filter((b) => b.status === 'NEEDS_REVIEW').length,
          approvedCount: bulletins.filter((b) => b.status === 'APPROVED').length,
          rejectedCount: bulletins.filter((b) => b.status === 'REJECTED').length,
          dlqCount: dlq.length,
          totalSkippedDuplicates: runs.reduce((acc, r) => acc + r.skippedDuplicateCount, 0),
          totalRetries: runs.reduce((acc, r) => acc + r.retriedCount, 0),
          latestRun: runs[0] ?? null,
        };

        sendJson(res, 200, { bulletins, dlq, runs, stats });
        return;
      }

      if (method === 'POST' && pathname === '/api/run') {
        const body = await readJsonBody(req);
        const summary = await runLocalPipeline({
          stateDir: STATE_DIR,
          resetState: Boolean(body.resetState),
          faults: {
            injectTransientError: Boolean(body.injectTransientError),
            injectPoisonPill: Boolean(body.injectPoisonPill),
            injectLowConfidence: Boolean(body.injectLowConfidence),
            injectSchemaRepairOnce: Boolean(body.injectSchemaRepairOnce),
          },
        });
        sendJson(res, 200, { summary });
        return;
      }

      const reviewMatch = pathname.match(/^\/api\/bulletins\/([^/]+)\/review$/);
      if (method === 'POST' && reviewMatch) {
        const idempotencyKey = decodeURIComponent(reviewMatch[1]);
        const body = await readJsonBody(req);
        const parsed = ReviewDecisionSchema.safeParse(body);
        if (!parsed.success) {
          sendJson(res, 400, { error: parsed.error.flatten() });
          return;
        }
        const { repository } = createStorage();
        const updated = await repository.applyReview(idempotencyKey, {
          ...parsed.data,
          reviewedAt: new Date().toISOString(),
        });
        if (!updated) {
          sendJson(res, 404, { error: 'Bulletin not found' });
          return;
        }
        sendJson(res, 200, { record: updated });
        return;
      }

      const replayMatch = pathname.match(/^\/api\/dlq\/([^/]+)\/replay$/);
      if (method === 'POST' && replayMatch) {
        const messageId = decodeURIComponent(replayMatch[1]);
        const { repository, queue } = createStorage();
        const replayed = await queue.replayDlqMessage(messageId, `replay-${Date.now()}`);
        if (!replayed) {
          sendJson(res, 404, { error: 'DLQ message not found' });
          return;
        }

        const batch = await queue.receiveBatch(1);
        const llm = new MockLlmProvider({});
        const observability = new CloudWatchEmfObservability({ emitToStdout: false });
        let outcome = null;
        for (const msg of batch) {
          outcome = await processQueueMessage(msg, { llm, repository, observability });
          await queue.ack(msg.messageId);
        }
        sendJson(res, 200, { replayed: true, outcome });
        return;
      }

      if (method === 'POST' && pathname === '/api/eval') {
        const report = await runEvaluation();
        sendJson(res, 200, { report });
        return;
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === resolve(currentFile)) {
  const port = Number(process.env.PORT ?? 4173);
  const server = createOpsServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`BulletinFlow Ops & Review Console running at http://127.0.0.1:${port}`);
  });
}
