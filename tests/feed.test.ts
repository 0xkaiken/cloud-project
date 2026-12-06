import { describe, expect, it } from 'vitest';
import {
  FeedValidationError,
  assertAllowedHost,
  parseJsonFeed,
  parseRssOrAtomFeed,
} from '../src/adapters/feed.js';

describe('feed adapter', () => {
  it('enforces allowed hosts', () => {
    expect(() =>
      assertAllowedHost('https://aws.amazon.com/about-aws/whats-new/recent/feed/', ['aws.amazon.com']),
    ).not.toThrow();

    expect(() =>
      assertAllowedHost('https://evil.example.com/feed.xml', ['aws.amazon.com']),
    ).toThrow(FeedValidationError);
  });

  it('parses JSON feeds with items array', () => {
    const items = parseJsonFeed(
      JSON.stringify({
        items: [
          {
            id: 'j-1',
            title: 'DynamoDB Update',
            body: 'DynamoDB now supports instant backups.',
            publishedAt: '2026-12-01T00:00:00Z',
          },
        ],
      }),
      'json-source',
    );
    expect(items).toHaveLength(1);
    expect(items[0].sourceId).toBe('json-source');
    expect(items[0].title).toBe('DynamoDB Update');
  });

  it('parses RSS 2.0 XML feeds', () => {
    const rss = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>AWS News</title>
          <item>
            <guid>rss-001</guid>
            <title>Lambda Graviton Pricing</title>
            <link>https://aws.amazon.com/lambda/pricing/</link>
            <description>20% price reduction for ARM64.</description>
            <pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>
          </item>
        </channel>
      </rss>`;
    const items = parseRssOrAtomFeed(rss, 'aws-rss');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('rss-001');
    expect(items[0].url).toBe('https://aws.amazon.com/lambda/pricing/');
  });

  it('parses Atom XML feeds', () => {
    const atom = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Cloud Security Feed</title>
        <entry>
          <id>atom-001</id>
          <title>CVE-2026-9999 Advisory</title>
          <link href="https://example.com/advisory/1" />
          <updated>2026-12-02T12:00:00Z</updated>
          <summary>Patch immediately to mitigate vulnerability.</summary>
        </entry>
      </feed>`;
    const items = parseRssOrAtomFeed(atom, 'sec-atom');
    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('atom-001');
    expect(items[0].body).toContain('Patch immediately');
  });
});
