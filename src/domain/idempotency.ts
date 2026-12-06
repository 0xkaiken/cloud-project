import { createHash } from 'node:crypto';
import type { NormalizedBulletin, RawBulletin } from './types.js';

export function normalizeText(input: string): string {
  return input
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function computeIdempotencyKey(sourceId: string, externalId: string): string {
  const canonical = `${sourceId.trim().toLowerCase()}::${externalId.trim().toLowerCase()}`;
  return sha256Hex(canonical).slice(0, 32);
}

export function computeContentHash(title: string, body: string): string {
  const canonical = `${normalizeText(title).toLowerCase()}\n${normalizeText(body).toLowerCase()}`;
  return sha256Hex(canonical).slice(0, 32);
}

export function normalizeBulletin(raw: RawBulletin, nowIso = new Date().toISOString()): NormalizedBulletin {
  const title = normalizeText(raw.title);
  const body = normalizeText(raw.body);
  return {
    idempotencyKey: computeIdempotencyKey(raw.sourceId, raw.id),
    contentHash: computeContentHash(title, body),
    externalId: raw.id.trim(),
    sourceId: raw.sourceId.trim(),
    title,
    body,
    url: raw.url,
    publishedAt: raw.publishedAt,
    ingestedAt: nowIso,
  };
}
