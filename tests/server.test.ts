import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createOpsServer } from '../src/local/server.js';

describe('Ops & Review Console HTTP API', () => {
  const server = createOpsServer();
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('serves the console HTML and executes pipeline, review, DLQ replay, and eval endpoints', async () => {
    const htmlRes = await fetch(`${baseUrl}/`);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('BulletinFlow — AWS AI Pipeline Ops Console');

    // Trigger chaos pipeline run with reset
    const runRes = await fetch(`${baseUrl}/api/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        resetState: true,
        injectTransientError: true,
        injectPoisonPill: true,
        injectLowConfidence: true,
      }),
    });
    expect(runRes.status).toBe(200);
    const runData = (await runRes.json()) as { summary: { dlqCount: number; needsReviewCount: number } };
    expect(runData.summary.dlqCount).toBe(1);
    expect(runData.summary.needsReviewCount).toBeGreaterThanOrEqual(1);

    // Fetch state
    const stateRes = await fetch(`${baseUrl}/api/state`);
    const state = (await stateRes.json()) as {
      bulletins: Array<{ idempotencyKey: string; status: string }>;
      dlq: Array<{ messageId: string }>;
    };
    expect(state.dlq.length).toBe(1);
    const reviewItem = state.bulletins.find((b) => b.status === 'NEEDS_REVIEW');
    expect(reviewItem).toBeDefined();

    // Approve review item
    const reviewRes = await fetch(
      `${baseUrl}/api/bulletins/${encodeURIComponent(reviewItem!.idempotencyKey)}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision: 'APPROVED',
          overrideCategory: 'developer_guide',
          reviewerNote: 'Approved in API test',
        }),
      },
    );
    expect(reviewRes.status).toBe(200);

    // Replay DLQ message
    const replayRes = await fetch(
      `${baseUrl}/api/dlq/${encodeURIComponent(state.dlq[0].messageId)}/replay`,
      { method: 'POST' },
    );
    expect(replayRes.status).toBe(200);

    // Run golden AI eval via API
    const evalRes = await fetch(`${baseUrl}/api/eval`, { method: 'POST' });
    const evalData = (await evalRes.json()) as { report: { passed: boolean; totalCases: number } };
    expect(evalData.report.passed).toBe(true);
    expect(evalData.report.totalCases).toBe(18);
  });
});
