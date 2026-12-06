import type { DlqMessage, NormalizedBulletin, QueueMessage } from '../../domain/types.js';

export interface MessageQueue {
  readonly maxReceiveCount: number;
  enqueue(bulletin: NormalizedBulletin, runId: string): Promise<QueueMessage>;
  receiveBatch(maxMessages?: number): Promise<QueueMessage[]>;
  ack(messageId: string): Promise<void>;
  nack(messageId: string, errorMessage: string, retryable?: boolean): Promise<'RETRIED' | 'MOVED_TO_DLQ'>;
  listPending(): Promise<QueueMessage[]>;
  listDlq(): Promise<DlqMessage[]>;
  replayDlqMessage(messageId: string, runId: string): Promise<QueueMessage | null>;
  clear(): Promise<void>;
}
