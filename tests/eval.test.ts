import { describe, expect, it } from 'vitest';
import { runEvaluation } from '../src/eval/run-eval.js';

describe('golden dataset AI evaluation', () => {
  it('meets accuracy and schema compliance quality gates', async () => {
    const report = await runEvaluation();
    expect(report.totalCases).toBe(18);
    expect(report.schemaPassRate).toBe(1);
    expect(report.categoryAccuracy).toBeGreaterThanOrEqual(0.85);
    expect(report.reviewRoutingAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(report.passed).toBe(true);
  });
});
