import { BULLETIN_CATEGORIES } from '../../domain/types.js';
import type { NormalizedBulletin } from '../../domain/types.js';

export const PROMPT_VERSION = 'v1.0.0';

export class TransientLlmError extends Error {
  readonly retryable = true;
  constructor(message: string) {
    super(message);
    this.name = 'TransientLlmError';
  }
}

export class PermanentLlmError extends Error {
  readonly retryable = false;
  constructor(message: string) {
    super(message);
    this.name = 'PermanentLlmError';
  }
}

export interface LlmRawResponse {
  rawJsonText: string;
  provider: string;
  modelId: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
}

export interface LlmProvider {
  readonly name: string;
  readonly modelId: string;
  classifyAndSummarize(
    bulletin: NormalizedBulletin,
    options?: { attempt?: number; repairPrompt?: string },
  ): Promise<LlmRawResponse>;
}

export function buildSystemPrompt(): string {
  return [
    'You are a technical bulletin triage assistant for a cloud engineering team.',
    `Classify each bulletin into exactly one category from: ${BULLETIN_CATEGORIES.join(', ')}.`,
    'If the bulletin is ambiguous, off-topic, or lacks enough technical detail to classify reliably, use category "unclassified" and set confidence below 0.65.',
    'Respond with ONLY a valid JSON object matching this exact schema:',
    '{',
    '  "category": "<one of the allowed categories>",',
    '  "confidence": <number between 0 and 1>,',
    '  "summary": "<concise 1-2 sentence technical summary, 10-500 chars>",',
    '  "keyTakeaways": ["<1 to 5 crisp action items or facts>"],',
    '  "tags": ["<1 to 8 lowercase kebab-case technical tags>"],',
    '  "reasoning": "<short 1-sentence justification for the category and confidence>"',
    '}',
  ].join('\n');
}

export function buildUserPrompt(bulletin: NormalizedBulletin, repairPrompt?: string): string {
  const base = [
    `Source: ${bulletin.sourceId}`,
    `Published: ${bulletin.publishedAt}`,
    `Title: ${bulletin.title}`,
    `Body: ${bulletin.body}`,
  ].join('\n');

  if (!repairPrompt) return base;
  return `${base}\n\nPrevious response failed schema validation: ${repairPrompt}\nReturn strictly valid JSON only.`;
}

// Approximate per-1M-token USD pricing for transparent cost observability
const MODEL_PRICING_PER_1M: Record<string, { input: number; output: number }> = {
  'amazon.nova-micro-v1:0': { input: 0.035, output: 0.14 },
  'anthropic.claude-3-5-haiku-20241022-v1:0': { input: 0.8, output: 4.0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'mock-bulletin-classifier-v1': { input: 0.0, output: 0.0 },
};

export function estimateCostUsd(modelId: string, inputTokens: number, outputTokens: number): number {
  const pricing = MODEL_PRICING_PER_1M[modelId] ?? { input: 0.1, output: 0.4 };
  const cost = (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000;
  return Math.round(cost * 1_000_000) / 1_000_000;
}
