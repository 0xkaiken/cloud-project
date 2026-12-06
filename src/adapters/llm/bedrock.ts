import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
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

export interface BedrockProviderConfig {
  region?: string;
  modelId?: string;
  client?: BedrockRuntimeClient;
}

export class BedrockLlmProvider implements LlmProvider {
  readonly name = 'bedrock';
  readonly modelId: string;
  private readonly client: BedrockRuntimeClient;

  constructor(config: BedrockProviderConfig = {}) {
    this.modelId = config.modelId ?? process.env.BEDROCK_MODEL_ID ?? 'amazon.nova-micro-v1:0';
    this.client =
      config.client ??
      new BedrockRuntimeClient({ region: config.region ?? process.env.AWS_REGION ?? 'eu-central-1' });
  }

  async classifyAndSummarize(
    bulletin: NormalizedBulletin,
    options?: { attempt?: number; repairPrompt?: string },
  ): Promise<LlmRawResponse> {
    const start = Date.now();
    try {
      const command = new ConverseCommand({
        modelId: this.modelId,
        system: [{ text: buildSystemPrompt() }],
        messages: [
          {
            role: 'user',
            content: [{ text: buildUserPrompt(bulletin, options?.repairPrompt) }],
          },
        ],
        inferenceConfig: {
          temperature: 0.1,
          maxTokens: 600,
        },
      });

      const response = await this.client.send(command);
      const textBlock = response.output?.message?.content?.find((b) => 'text' in b && b.text);
      const rawJsonText = textBlock && 'text' in textBlock ? (textBlock.text ?? '') : '';

      const inputTokens = response.usage?.inputTokens ?? 0;
      const outputTokens = response.usage?.outputTokens ?? 0;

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
    } catch (err) {
      const name = err instanceof Error ? err.name : 'UnknownError';
      const msg = err instanceof Error ? err.message : String(err);
      if (
        name.includes('Throttling') ||
        name.includes('ServiceUnavailable') ||
        name.includes('Timeout') ||
        msg.includes('429')
      ) {
        throw new TransientLlmError(`Bedrock transient error (${name}): ${msg}`);
      }
      throw err;
    }
  }
}
