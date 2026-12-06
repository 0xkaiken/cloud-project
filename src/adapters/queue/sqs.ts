import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { DlqMessage, NormalizedBulletin, QueueMessage } from '../../domain/types.js';
import type { MessageQueue } from './queue.js';

export interface SqsQueueConfig {
  queueUrl: string;
  region?: string;
  maxReceiveCount?: number;
  client?: SQSClient;
}

export class SqsMessageQueue implements MessageQueue {
  readonly maxReceiveCount: number;
  private readonly queueUrl: string;
  private readonly client: SQSClient;

  constructor(config: SqsQueueConfig) {
    this.queueUrl = config.queueUrl;
    this.maxReceiveCount = config.maxReceiveCount ?? 3;
    this.client =
      config.client ??
      new SQSClient({ region: config.region ?? process.env.AWS_REGION ?? 'eu-central-1' });
  }

  async enqueue(bulletin: NormalizedBulletin, runId: string): Promise<QueueMessage> {
    const now = new Date().toISOString();
    const body = JSON.stringify({ runId, bulletin });
    const res = await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: body,
        MessageAttributes: {
          idempotencyKey: { DataType: 'String', StringValue: bulletin.idempotencyKey },
          runId: { DataType: 'String', StringValue: runId },
        },
      }),
    );

    return {
      messageId: res.MessageId ?? bulletin.idempotencyKey,
      runId,
      bulletin,
      receiveCount: 0,
      enqueuedAt: now,
      availableAt: now,
    };
  }

  // In AWS Lambda, SQS triggers the processor via EventSourceMapping with partial batch reporting.
  async receiveBatch(): Promise<QueueMessage[]> {
    return [];
  }

  async ack(): Promise<void> {
    // Handled automatically by Lambda SQS EventSourceMapping on success
  }

  async nack(): Promise<'RETRIED' | 'MOVED_TO_DLQ'> {
    // Handled automatically by SQS redrive policy when returned in batchItemFailures
    return 'RETRIED';
  }

  async listPending(): Promise<QueueMessage[]> {
    return [];
  }

  async listDlq(): Promise<DlqMessage[]> {
    return [];
  }

  async replayDlqMessage(): Promise<QueueMessage | null> {
    return null;
  }

  async clear(): Promise<void> {
    throw new Error('clear() is not supported on SQS queues');
  }
}
