import { describe, expect, test } from 'bun:test';
import {
  classifyUrlClass,
  extractGeoObservation,
  hashNormalizedPrompt,
  normalizeCitedUrl,
  truncateExcerpt,
} from './extract';

describe('geo/extract', () => {
  test('normalizes URLs by stripping tracking params, hash, and www', () => {
    const norm = normalizeCitedUrl(
      'https://www.SaaSHub.com/exampleapp-status/?utm_source=chatgpt.com&ref=abc#section',
    );
    expect(norm?.domain).toBe('saashub.com');
    expect(norm?.normalizedUrl).toBe('https://saashub.com/exampleapp-status');
  });

  test('hashes equivalent prompts identically', () => {
    expect(hashNormalizedPrompt('  Best   Video API ')).toBe(
      hashNormalizedPrompt('best video api'),
    );
  });

  test('classifies URL classes deterministically', () => {
    expect(classifyUrlClass('reddit.com', 'https://reddit.com/r/LocalLLaMA/123').urlClass).toBe(
      'community',
    );
    expect(classifyUrlClass('github.com', 'https://github.com/org/repo').urlClass).toBe(
      'developer_registry',
    );
    expect(classifyUrlClass('youtube.com', 'https://youtube.com/watch?v=1').urlClass).toBe('video');
    expect(classifyUrlClass('g2.com', 'https://g2.com/products/exampleapp').urlClass).toBe(
      'directory',
    );
    expect(
      classifyUrlClass('example.com', 'https://example.com/blog/best-video-apis').urlClass,
    ).toBe('comparison_editorial');
  });

  test('extracts brand mentions, list position, citations, and competitors', () => {
    const out = extractGeoObservation({
      siteDomain: 'partner.example.com',
      siteName: 'ExampleApp',
      competitorDomains: ['fal.ai', 'replicate.com'],
      observation: {
        responseText:
          'Top video APIs:\n1. fal.ai — fast endpoints\n2. ExampleApp — unified video & image API\n3. Replicate — open weights',
        citations: [
          { url: 'https://fal.ai/models?utm_source=chatgpt.com', title: 'fal.ai' },
          { url: 'https://partner.example.com/docs/getting-started', title: 'ExampleApp Docs' },
          { url: 'https://www.saashub.com/exampleapp-status', title: 'SaaSHub' },
        ],
        fanoutQueries: ['best video api', 'fal.ai alternatives'],
        rawCostMicros: 11_000,
      },
    });
    expect(out.brandMentioned).toBe(true);
    expect(out.brandPosition).toBe(2);
    expect(out.ownDomainCited).toBe(true);
    expect(out.competitorsMentioned.sort()).toEqual(['fal.ai', 'replicate.com']);
    expect(out.citedUrls).toHaveLength(3);
    expect(out.fanoutQueries).toHaveLength(2);
    expect(out.rawCostMicros).toBe(11_000);
  });

  test('caps response excerpts to 4 KB', () => {
    const big = 'a'.repeat(8000);
    expect(Buffer.byteLength(truncateExcerpt(big) ?? '', 'utf8')).toBeLessThanOrEqual(4096);
  });
});
