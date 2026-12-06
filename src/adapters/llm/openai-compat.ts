import type { NormalizedBulletin } from '../../domain/types.js';
import {
  PROMPT_VERSION,
  TransientLlmError,
  buildSystemPrompt,
  buildUserPrompt,
  estimateCostUsd,
  type LlmProvider,
  type LlmRawResponse,
} from './provider.js';

export interface OpenAiCompatConfig {
  apiKey: string;
  baseUrl?: string;
  modelId?: string;
}

export class OpenAiCompatLlmProvider implements LlmProvider {
  readonly name = 'openai-compat';
  readonly modelId: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: OpenAiCompatConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    this.modelId = config.modelId ?? 'gpt-4o-mini';
  }

  async classifyAndSummarize(
    bulletin: NormalizedBulletin,
    options?: { attempt?: number; repairPrompt?: string },
  ): Promise<LlmRawResponse> {
    const start = Date.now();
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: this.modelId,
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: buildSystemPrompt() },
          { role: 'user', content: buildUserPrompt(bulletin, options?.repairPrompt) },
        ],
      }),
    });

    if (res.status === 429 || res.status >= 500) {
      throw new TransientLlmError(`OpenAI-compat transient HTTP ${res.status}`);
    }
    if (!res.ok) {
      throw new Error(`OpenAI-compat HTTP ${res.status}: ${await res.text()}`);
    }

    const payload = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };

    const rawJsonText = payload.choices?.[0]?.message?.content ?? '';
    const inputTokens = payload.usage?.prompt_tokens ?? 0;
    const outputTokens = payload.usage?.completion_tokens ?? 0;

    return {
      rawJsonText,
      provider: this.name,
      modelId: this.modelId,
      promptVersion: PROMPT_VERSION,
      inputTokens,
      outputTokens,
      estimatedCostUsd: estimateCostUsd(this.modelId, inputTokens, outputTokens),
      latencyMs: Date.now() - start,
    };
  }
}
