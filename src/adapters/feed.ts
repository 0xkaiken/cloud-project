import { readFile } from 'node:fs/promises';
import { XMLParser } from 'fast-xml-parser';
import { RawBulletinSchema } from '../domain/schemas.js';
import type { RawBulletin } from '../domain/types.js';

export interface FeedFetchOptions {
  sourceUrlOrPath: string;
  sourceId?: string;
  allowedHosts?: string[];
  timeoutMs?: number;
}

export class FeedValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FeedValidationError';
  }
}

function isHttpUrl(target: string): boolean {
  return target.startsWith('http://') || target.startsWith('https://');
}

export function assertAllowedHost(urlString: string, allowedHosts?: string[]): void {
  if (!allowedHosts || allowedHosts.length === 0) return;
  const parsed = new URL(urlString);
  const host = parsed.hostname.toLowerCase();
  const allowed = allowedHosts.map((h) => h.trim().toLowerCase());
  if (!allowed.includes(host)) {
    throw new FeedValidationError(
      `Feed host "${host}" is not in allowed hosts [${allowed.join(', ')}]`,
    );
  }
}

export function parseJsonFeed(rawText: string, defaultSourceId: string): RawBulletin[] {
  const parsed = JSON.parse(rawText) as unknown;
  const items: unknown[] = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null
      ? ((parsed as Record<string, unknown>).items as unknown[]) ??
        ((parsed as Record<string, unknown>).entries as unknown[]) ??
        []
      : [];

  if (!Array.isArray(items)) {
    throw new FeedValidationError('JSON feed must be an array or contain an items/entries array');
  }

  return items.map((item, index) => {
    const obj = (item ?? {}) as Record<string, unknown>;
    const candidate = {
      id: String(obj.id ?? obj.guid ?? obj.url ?? `json-item-${index}`),
      sourceId: String(obj.sourceId ?? defaultSourceId),
      title: String(obj.title ?? ''),
      body: String(obj.body ?? obj.content ?? obj.summary ?? obj.description ?? ''),
      url: typeof obj.url === 'string' ? obj.url : typeof obj.link === 'string' ? obj.link : undefined,
      publishedAt: String(obj.publishedAt ?? obj.pubDate ?? obj.updated ?? new Date().toISOString()),
      rawMetadata: typeof obj.rawMetadata === 'object' && obj.rawMetadata !== null
        ? (obj.rawMetadata as Record<string, unknown>)
        : undefined,
    };
    return RawBulletinSchema.parse(candidate);
  });
}

export function parseRssOrAtomFeed(xmlText: string, defaultSourceId: string): RawBulletin[] {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: true,
  });
  const doc = parser.parse(xmlText) as Record<string, unknown>;

  // RSS 2.0: rss.channel.item
  const rssChannel = (doc.rss as Record<string, unknown> | undefined)?.channel as
    | Record<string, unknown>
    | undefined;
  if (rssChannel?.item) {
    const rawItems = Array.isArray(rssChannel.item) ? rssChannel.item : [rssChannel.item];
    return rawItems.map((entry, idx) => {
      const item = entry as Record<string, unknown>;
      const guidRaw = item.guid;
      const guid =
        typeof guidRaw === 'object' && guidRaw !== null
          ? String((guidRaw as Record<string, unknown>)['#text'] ?? `rss-${idx}`)
          : String(guidRaw ?? item.link ?? `rss-${idx}`);

      return RawBulletinSchema.parse({
        id: guid,
        sourceId: defaultSourceId,
        title: String(item.title ?? ''),
        body: String(item['content:encoded'] ?? item.description ?? item.title ?? ''),
        url: typeof item.link === 'string' ? item.link : undefined,
        publishedAt: String(item.pubDate ?? new Date().toISOString()),
      });
    });
  }

  // Atom: feed.entry
  const atomFeed = doc.feed as Record<string, unknown> | undefined;
  if (atomFeed?.entry) {
    const rawEntries = Array.isArray(atomFeed.entry) ? atomFeed.entry : [atomFeed.entry];
    return rawEntries.map((entry, idx) => {
      const item = entry as Record<string, unknown>;
      const linkObj = item.link as Record<string, unknown> | string | undefined;
      const url =
        typeof linkObj === 'string'
          ? linkObj
          : typeof linkObj === 'object' && linkObj !== null
            ? String(linkObj['@_href'] ?? '')
            : undefined;
      const contentRaw = item.content ?? item.summary ?? item.title ?? '';
      const body =
        typeof contentRaw === 'object' && contentRaw !== null
          ? String((contentRaw as Record<string, unknown>)['#text'] ?? '')
          : String(contentRaw);

      return RawBulletinSchema.parse({
        id: String(item.id ?? url ?? `atom-${idx}`),
        sourceId: defaultSourceId,
        title: String(
          typeof item.title === 'object' && item.title !== null
            ? (item.title as Record<string, unknown>)['#text'] ?? ''
            : item.title ?? '',
        ),
        body,
        url: url || undefined,
        publishedAt: String(item.updated ?? item.published ?? new Date().toISOString()),
      });
    });
  }

  throw new FeedValidationError('Unsupported XML feed format (expected RSS 2.0 or Atom)');
}

export async function fetchBulletinsFromSource(options: FeedFetchOptions): Promise<RawBulletin[]> {
  const sourceId = options.sourceId ?? 'tech-bulletins';
  let rawContent: string;

  if (isHttpUrl(options.sourceUrlOrPath)) {
    assertAllowedHost(options.sourceUrlOrPath, options.allowedHosts);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000);
    try {
      const res = await fetch(options.sourceUrlOrPath, {
        signal: controller.signal,
        headers: { 'User-Agent': 'BulletinFlow/1.0 (+https://github.com/0xkaiken/cloud-project)' },
      });
      if (!res.ok) {
        throw new Error(`Feed fetch failed with HTTP ${res.status}`);
      }
      rawContent = await res.text();
    } finally {
      clearTimeout(timer);
    }
  } else {
    const filePath = options.sourceUrlOrPath.startsWith('file://')
      ? new URL(options.sourceUrlOrPath)
      : options.sourceUrlOrPath;
    rawContent = await readFile(filePath, 'utf8');
  }

  const trimmed = rawContent.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return parseJsonFeed(trimmed, sourceId);
  }
  if (trimmed.startsWith('<')) {
    return parseRssOrAtomFeed(trimmed, sourceId);
  }
  throw new FeedValidationError('Unable to detect feed format (expected JSON or RSS/Atom XML)');
}
