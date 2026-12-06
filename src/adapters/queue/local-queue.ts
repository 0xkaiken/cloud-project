import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DlqMessage, NormalizedBulletin, QueueMessage } from '../../domain/types.js';
import type { MessageQueue } from './queue.js';

interface PersistedQueueState {
  pending: QueueMessage[];
  inFlight: Record<string, QueueMessage>;
  dlq: DlqMessage[];
}

export class LocalMessageQueue implements MessageQueue {
  readonly maxReceiveCount: number;
  private readonly filePath?: string;
  private state: PersistedQueueState = {
    pending: [],
    inFlight: {},
    dlq: [],
  };
  private loaded = false;

  constructor(options?: { maxReceiveCount?: number; filePath?: string }) {
    this.maxReceiveCount = options?.maxReceiveCount ?? 3;
    this.filePath = options?.filePath;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath) return;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedQueueState>;
      this.state = {
        pending: parsed.pending ?? [],
        inFlight: parsed.inFlight ?? {},
        dlq: parsed.dlq ?? [],
      };
    } catch {
      // Fresh queue file
    }
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  async enqueue(bulletin: NormalizedBulletin, runId: string): Promise<QueueMessage> {
    await this.ensureLoaded();
    const now = new Date().toISOString();
    const msg: QueueMessage = {
      messageId: randomUUID(),
      runId,
      bulletin,
      receiveCount: 0,
      enqueuedAt: now,
      availableAt: now,
    };
    this.state.pending.push(msg);
    await this.persist();
    return msg;
  }

  async receiveBatch(maxMessages = 5): Promise<QueueMessage[]> {
    await this.ensureLoaded();
    const batch = this.state.pending.splice(0, maxMessages).map((msg) => ({
      ...msg,
      receiveCount: msg.receiveCount + 1,
    }));
    for (const msg of batch) {
      this.state.inFlight[msg.messageId] = msg;
    }
    await this.persist();
    return batch;
  }

  async ack(messageId: string): Promise<void> {
    await this.ensureLoaded();
    delete this.state.inFlight[messageId];
    await this.persist();
  }

  async nack(
    messageId: string,
    errorMessage: string,
    retryable = true,
  ): Promise<'RETRIED' | 'MOVED_TO_DLQ'> {
    await this.ensureLoaded();
    const msg = this.state.inFlight[messageId];
    if (!msg) return 'MOVED_TO_DLQ';
    delete this.state.inFlight[messageId];

    const updated: QueueMessage = {
      ...msg,
      lastError: errorMessage,
      availableAt: new Date().toISOString(),
    };

    if (!retryable || updated.receiveCount >= this.maxReceiveCount) {
      this.state.dlq.unshift({
        ...updated,
        failedAt: new Date().toISOString(),
        failureReason: errorMessage,
      });
      await this.persist();
      return 'MOVED_TO_DLQ';
    }

    this.state.pending.push(updated);
    await this.persist();
    return 'RETRIED';
  }

  async listPending(): Promise<QueueMessage[]> {
    await this.ensureLoaded();
    return [...this.state.pending];
  }

  async listDlq(): Promise<DlqMessage[]> {
    await this.ensureLoaded();
    return [...this.state.dlq];
  }

  async replayDlqMessage(messageId: string, runId: string): Promise<QueueMessage | null> {
    await this.ensureLoaded();
    const idx = this.state.dlq.findIndex((m) => m.messageId === messageId);
    if (idx === -1) return null;
    const [dlqItem] = this.state.dlq.splice(idx, 1);
    const replayed: QueueMessage = {
      messageId: randomUUID(),
      runId,
      bulletin: dlqItem.bulletin,
      receiveCount: 0,
      enqueuedAt: new Date().toISOString(),
      availableAt: new Date().toISOString(),
    };
    this.state.pending.push(replayed);
    await this.persist();
    return replayed;
  }

  async clear(): Promise<void> {
    this.loaded = true;
    this.state = { pending: [], inFlight: {}, dlq: [] };
    await this.persist();
  }
}
