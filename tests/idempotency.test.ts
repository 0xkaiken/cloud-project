import { describe, expect, it } from 'vitest';
import {
  computeContentHash,
  computeIdempotencyKey,
  normalizeBulletin,
  normalizeText,
} from '../src/domain/idempotency.js';

describe('idempotency & normalization', () => {
  it('strips HTML tags and collapses whitespace', () => {
    expect(normalizeText('  <p>Hello   <b>AWS</b></p>\n  World  ')).toBe('Hello AWS World');
  });

  it('produces identical idempotency keys regardless of casing or padding', () => {
    const a = computeIdempotencyKey('AWS-Feed', 'Item-123');
    const b = computeIdempotencyKey(' aws-feed ', ' item-123 ');
    expect(a).toBe(b);
    expect(a).toHaveLength(32);
  });

  it('produces identical content hashes for equivalent HTML and plain text bodies', () => {
    const a = computeContentHash('Lambda Update', '<p>Lambda now supports Node 24.</p>');
    const b = computeContentHash('lambda update', 'Lambda   now supports Node 24.');
    expect(a).toBe(b);
  });

  it('normalizes a raw bulletin into a deterministic NormalizedBulletin', () => {
    const normalized = normalizeBulletin(
      {
        id: 'b-1',
        sourceId: 'feed-a',
        title: ' <b>New Release</b> ',
        body: 'Details   here.',
        publishedAt: '2026-12-01T00:00:00Z',
      },
      '2026-12-01T01:00:00Z',
    );
    expect(normalized.title).toBe('New Release');
    expect(normalized.body).toBe('Details here.');
    expect(normalized.ingestedAt).toBe('2026-12-01T01:00:00Z');
  });
});
