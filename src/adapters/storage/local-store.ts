import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BulletinRecord, PipelineRunSummary, ReviewAction } from '../../domain/types.js';
import type {
  BulletinRepository,
  ListBulletinsFilter,
  PutIfAbsentResult,
} from './repository.js';

interface PersistedState {
  records: Record<string, BulletinRecord>;
  contentHashes: Record<string, string>;
  runs: PipelineRunSummary[];
}

export class LocalBulletinRepository implements BulletinRepository {
  private readonly filePath?: string;
  private state: PersistedState = {
    records: {},
    contentHashes: {},
    runs: [],
  };
  private loaded = false;

  constructor(filePath?: string) {
    this.filePath = filePath;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (!this.filePath) return;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      this.state = {
        records: parsed.records ?? {},
        contentHashes: parsed.contentHashes ?? {},
        runs: parsed.runs ?? [],
      };
    } catch {
      // Fresh state file
    }
  }

  private async persist(): Promise<void> {
    if (!this.filePath) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  async exists(idempotencyKey: string, contentHash?: string): Promise<boolean> {
    await this.ensureLoaded();
    if (this.state.records[idempotencyKey]) return true;
    if (contentHash && this.state.contentHashes[contentHash]) return true;
    return false;
  }

  async putIfAbsent(record: BulletinRecord): Promise<PutIfAbsentResult> {
    await this.ensureLoaded();
    if (this.state.records[record.idempotencyKey]) {
      return { inserted: false, reason: 'DUPLICATE_KEY' };
    }
    if (this.state.contentHashes[record.contentHash]) {
      return { inserted: false, reason: 'DUPLICATE_CONTENT' };
    }
    this.state.records[record.idempotencyKey] = record;
    this.state.contentHashes[record.contentHash] = record.idempotencyKey;
    await this.persist();
    return { inserted: true };
  }

  async getByIdempotencyKey(idempotencyKey: string): Promise<BulletinRecord | null> {
    await this.ensureLoaded();
    return this.state.records[idempotencyKey] ?? null;
  }

  async list(filter?: ListBulletinsFilter): Promise<BulletinRecord[]> {
    await this.ensureLoaded();
    let items = Object.values(this.state.records);

    if (filter?.status) {
      items = items.filter((r) => r.status === filter.status);
    }
    if (filter?.category) {
      items = items.filter(
        (r) => (r.review?.overrideCategory ?? r.classification.category) === filter.category,
      );
    }
    if (filter?.search) {
      const q = filter.search.toLowerCase();
      items = items.filter(
        (r) =>
          r.title.toLowerCase().includes(q) ||
          r.classification.summary.toLowerCase().includes(q) ||
          r.classification.tags.some((t) => t.toLowerCase().includes(q)),
      );
    }

    return items.sort((a, b) => b.processedAt.localeCompare(a.processedAt));
  }

  async applyReview(idempotencyKey: string, review: ReviewAction): Promise<BulletinRecord | null> {
    await this.ensureLoaded();
    const existing = this.state.records[idempotencyKey];
    if (!existing) return null;

    const updated: BulletinRecord = {
      ...existing,
      status: review.decision,
      review,
    };
    this.state.records[idempotencyKey] = updated;
    await this.persist();
    return updated;
  }

  async recordRunSummary(summary: PipelineRunSummary): Promise<void> {
    await this.ensureLoaded();
    this.state.runs.unshift(summary);
    this.state.runs = this.state.runs.slice(0, 50);
    await this.persist();
  }

  async listRunSummaries(limit = 20): Promise<PipelineRunSummary[]> {
    await this.ensureLoaded();
    return this.state.runs.slice(0, limit);
  }

  async clear(): Promise<void> {
    this.loaded = true;
    this.state = { records: {}, contentHashes: {}, runs: [] };
    await this.persist();
  }
}
