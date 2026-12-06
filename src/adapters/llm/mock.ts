import type { BulletinCategory, ClassificationOutput, NormalizedBulletin } from '../../domain/types.js';
import {
  PROMPT_VERSION,
  PermanentLlmError,
  TransientLlmError,
  estimateCostUsd,
  type LlmProvider,
  type LlmRawResponse,
} from './provider.js';

export interface MockLlmFaultConfig {
  /** Fail on attempt 1 with a retryable error, succeed on attempt >= 2 */
  injectTransientError?: boolean;
  /** Always fail for bulletins containing "[POISON]" or matching these externalIds */
  injectPoisonPill?: boolean;
  /** Force low confidence for bulletins containing "[AMBIGUOUS]" or matching these externalIds */
  injectLowConfidence?: boolean;
  /** Force malformed JSON once to exercise schema repair */
  injectSchemaRepairOnce?: boolean;
  transientTargetIds?: string[];
  poisonTargetIds?: string[];
  lowConfidenceTargetIds?: string[];
  simulatedLatencyMs?: number;
}

interface CategoryRule {
  category: Exclude<BulletinCategory, 'unclassified'>;
  keywords: Array<{ term: string; weight: number }>;
  defaultTags: string[];
}

const CATEGORY_RULES: CategoryRule[] = [
  {
    category: 'security_advisory',
    keywords: [
      { term: 'cve-', weight: 4 },
      { term: 'vulnerability', weight: 3 },
      { term: 'security advisory', weight: 4 },
      { term: 'security patch', weight: 3 },
      { term: 'privilege escalation', weight: 3 },
      { term: 'zero-day', weight: 4 },
      { term: 'rotate credentials', weight: 3 },
      { term: 'tls', weight: 1.5 },
      { term: 'iam policy', weight: 1.5 },
      { term: 'patch immediately', weight: 3 },
    ],
    defaultTags: ['security', 'advisory'],
  },
  {
    category: 'deprecation_breaking',
    keywords: [
      { term: 'deprecat', weight: 4 },
      { term: 'end of life', weight: 4 },
      { term: 'eol', weight: 3 },
      { term: 'breaking change', weight: 4 },
      { term: 'will be removed', weight: 3 },
      { term: 'migration required', weight: 3 },
      { term: 'sunset', weight: 3 },
      { term: 'no longer supported', weight: 3.5 },
    ],
    defaultTags: ['deprecation', 'migration'],
  },
  {
    category: 'pricing_billing',
    keywords: [
      { term: 'pricing', weight: 3.5 },
      { term: 'price reduction', weight: 4 },
      { term: 'billing', weight: 3 },
      { term: 'free tier', weight: 3 },
      { term: 'cost savings', weight: 2.5 },
      { term: 'per gb', weight: 2.5 },
      { term: 'per 1m tokens', weight: 3 },
      { term: 'discount', weight: 2 },
    ],
    defaultTags: ['pricing', 'finops'],
  },
  {
    category: 'incident_maintenance',
    keywords: [
      { term: 'incident', weight: 3.5 },
      { term: 'outage', weight: 4 },
      { term: 'degraded', weight: 3 },
      { term: 'maintenance window', weight: 4 },
      { term: 'scheduled maintenance', weight: 4 },
      { term: 'postmortem', weight: 3.5 },
      { term: 'elevated error rates', weight: 3.5 },
      { term: 'root cause', weight: 2.5 },
    ],
    defaultTags: ['incident', 'reliability'],
  },
  {
    category: 'product_update',
    keywords: [
      { term: 'generally available', weight: 3.5 },
      { term: 'now supports', weight: 3 },
      { term: 'announcing', weight: 2.5 },
      { term: 'new release', weight: 3 },
      { term: 'introduces', weight: 2.5 },
      { term: 'launches', weight: 3 },
      { term: 'feature update', weight: 3 },
      { term: 'v2.', weight: 1.5 },
      { term: 'bedrock', weight: 1 },
      { term: 'lambda', weight: 1 },
    ],
    defaultTags: ['release', 'cloud'],
  },
  {
    category: 'developer_guide',
    keywords: [
      { term: 'how to', weight: 3 },
      { term: 'best practices', weight: 3.5 },
      { term: 'tutorial', weight: 3.5 },
      { term: 'reference architecture', weight: 3.5 },
      { term: 'walkthrough', weight: 3 },
      { term: 'pattern', weight: 2 },
      { term: 'step-by-step', weight: 3 },
      { term: 'deep dive', weight: 2.5 },
    ],
    defaultTags: ['architecture', 'guide'],
  },
];

function extractTechTags(text: string, fallback: string[]): string[] {
  const knownTech = [
    'aws',
    'lambda',
    'sqs',
    'dynamodb',
    'bedrock',
    'eventbridge',
    'cloudwatch',
    'cdk',
    'kubernetes',
    'docker',
    'iam',
    's3',
    'rds',
    'typescript',
    'python',
    'llm',
    'rag',
    'security',
  ];
  const lower = text.toLowerCase();
  const matched = knownTech.filter((t) => lower.includes(t));
  const combined = Array.from(new Set([...matched, ...fallback])).slice(0, 5);
  return combined.length > 0 ? combined : ['general'];
}

function buildSummary(title: string, body: string): string {
  const sentences = body
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 15);
  const lead = sentences.slice(0, 2).join(' ');
  const candidate = lead || `${title}. ${body}`;
  return candidate.length > 320 ? `${candidate.slice(0, 317)}...` : candidate;
}

function buildTakeaways(category: BulletinCategory, title: string, body: string): string[] {
  const sentences = body
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 12 && s.length <= 180);

  if (sentences.length >= 2) {
    return sentences.slice(0, 3);
  }
  const actionByCategory: Record<BulletinCategory, string> = {
    product_update: 'Evaluate new capability against current roadmap.',
    security_advisory: 'Audit affected workloads and apply recommended remediation.',
    deprecation_breaking: 'Schedule migration before the announced cutoff date.',
    pricing_billing: 'Review workload cost projections under updated pricing.',
    incident_maintenance: 'Verify regional exposure and monitor status updates.',
    developer_guide: 'Bookmark pattern for upcoming architecture reviews.',
    unclassified: 'Requires human triage due to ambiguous or insufficient context.',
  };
  return [title.slice(0, 160), actionByCategory[category]];
}

export class MockLlmProvider implements LlmProvider {
  readonly name = 'mock';
  readonly modelId = 'mock-bulletin-classifier-v1';
  private readonly faults: MockLlmFaultConfig;
  private readonly seenTransientIds = new Set<string>();
  private readonly seenRepairIds = new Set<string>();

  constructor(faults: MockLlmFaultConfig = {}) {
    this.faults = faults;
  }

  async classifyAndSummarize(
    bulletin: NormalizedBulletin,
    options?: { attempt?: number; repairPrompt?: string },
  ): Promise<LlmRawResponse> {
    const start = Date.now();
    const attempt = options?.attempt ?? 1;
    const combinedText = `${bulletin.title} ${bulletin.body}`;
    const lower = combinedText.toLowerCase();

    if (this.faults.simulatedLatencyMs && this.faults.simulatedLatencyMs > 0) {
      await new Promise((r) => setTimeout(r, this.faults.simulatedLatencyMs));
    }

    // 1. Poison pill fault (always fails -> routes to DLQ after maxReceiveCount)
    const isPoison =
      (this.faults.injectPoisonPill && lower.includes('[poison]')) ||
      this.faults.poisonTargetIds?.includes(bulletin.externalId);
    if (isPoison) {
      throw new PermanentLlmError(
        `Simulated poison-pill failure for bulletin ${bulletin.externalId}: upstream payload rejected`,
      );
    }

    // 2. Transient throttling fault (fails first time, recovers on retry)
    const isTransientTarget =
      (this.faults.injectTransientError &&
        (lower.includes('[transient]') ||
          this.faults.transientTargetIds?.includes(bulletin.externalId) ||
          this.seenTransientIds.size === 0)) ||
      this.faults.transientTargetIds?.includes(bulletin.externalId);

    if (isTransientTarget && attempt === 1 && !this.seenTransientIds.has(bulletin.idempotencyKey)) {
      this.seenTransientIds.add(bulletin.idempotencyKey);
      throw new TransientLlmError(
        `Simulated HTTP 429 ThrottlingException on attempt 1 for ${bulletin.externalId}`,
      );
    }

    // 3. Schema repair simulation (returns broken JSON on first call, valid on repair)
    if (
      this.faults.injectSchemaRepairOnce &&
      !options?.repairPrompt &&
      !this.seenRepairIds.has(bulletin.idempotencyKey)
    ) {
      this.seenRepairIds.add(bulletin.idempotencyKey);
      return {
        rawJsonText: '{"category": "invalid_cat", "confidence": 1.8}',
        provider: this.name,
        modelId: this.modelId,
        promptVersion: PROMPT_VERSION,
        inputTokens: Math.ceil(combinedText.length / 4),
        outputTokens: 18,
        estimatedCostUsd: 0,
        latencyMs: Math.max(2, Date.now() - start),
      };
    }

    // 4. Deterministic rule-based classification scoring
    const scores = CATEGORY_RULES.map((rule) => {
      const score = rule.keywords.reduce(
        (acc, kw) => (lower.includes(kw.term) ? acc + kw.weight : acc),
        0,
      );
      return { rule, score };
    }).sort((a, b) => b.score - a.score);

    const best = scores[0];
    const second = scores[1];

    const forceLowConfidence =
      (this.faults.injectLowConfidence && lower.includes('[ambiguous]')) ||
      this.faults.lowConfidenceTargetIds?.includes(bulletin.externalId);

    let category: BulletinCategory = 'unclassified';
    let confidence = 0.42;
    let reasoning = 'No strong category signals detected; routing to human review.';

    if (forceLowConfidence) {
      category = best.score > 0 ? best.rule.category : 'unclassified';
      confidence = 0.51;
      reasoning = 'Ambiguous wording produced low classification confidence; human review recommended.';
    } else if (best.score >= 3) {
      category = best.rule.category;
      const margin = best.score - (second?.score ?? 0);
      confidence = Math.min(0.97, Math.round((0.76 + Math.min(0.18, best.score * 0.02 + margin * 0.02)) * 100) / 100);
      reasoning = `Matched high-signal ${category.replace('_', ' ')} indicators (score=${best.score.toFixed(1)}, margin=${margin.toFixed(1)}).`;
    } else if (best.score >= 1.5) {
      category = best.rule.category;
      confidence = 0.62;
      reasoning = `Weak category signal (score=${best.score.toFixed(1)}); confidence below auto-approve threshold.`;
    }

    const output: ClassificationOutput = {
      category,
      confidence,
      summary: buildSummary(bulletin.title, bulletin.body),
      keyTakeaways: buildTakeaways(category, bulletin.title, bulletin.body),
      tags: extractTechTags(combinedText, best.score > 0 ? best.rule.defaultTags : ['triage']),
      reasoning,
    };

    const rawJsonText = JSON.stringify(output);
    const inputTokens = Math.ceil((combinedText.length + 450) / 4);
    const outputTokens = Math.ceil(rawJsonText.length / 4);

    return {
      rawJsonText,
      provider: this.name,
      modelId: this.modelId,
      promptVersion: PROMPT_VERSION,
      inputTokens,
      outputTokens,
      estimatedCostUsd: estimateCostUsd(this.modelId, inputTokens, outputTokens),
      latencyMs: Math.max(3, Date.now() - start),
    };
  }
}
