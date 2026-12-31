import { describe, expect, test } from 'bun:test';
import {
  analyzeSitemapXmlHygiene,
  buildSitemapHygieneFindings,
  findRobotsBlockedSitemapUrls,
  inspectSampledSitemapUrls,
  selectStratifiedSitemapSample,
  SITEMAP_MAX_URLS,
} from './sitemap-hygiene';

describe('sitemap-hygiene', () => {
  test('flags future and all-same-as-fetch lastmod values', () => {
    const now = new Date('2026-12-29T10:00:00Z');
    const identicalToday = Array.from(
      { length: 10 },
      (_, i) =>
        `<url><loc>https://example.com/p-${i}</loc><lastmod>2026-12-29T08:00:00Z</lastmod></url>`,
    ).join('');
    const sameReport = analyzeSitemapXmlHygiene(`<urlset>${identicalToday}</urlset>`, now);
    expect(sameReport.suspiciousLastmod?.kind).toBe('all_same_as_fetch');

    const futureXml = `<urlset><url><loc>https://example.com/a</loc><lastmod>2027-01-15</lastmod></url></urlset>`;
    const futureReport = analyzeSitemapXmlHygiene(futureXml, now);
    expect(futureReport.suspiciousLastmod?.kind).toBe('future_date');

    const variedXml = Array.from(
      { length: 10 },
      (_, i) =>
        `<url><loc>https://example.com/p-${i}</loc><lastmod>2026-11-0${i + 1}</lastmod></url>`,
    ).join('');
    const variedReport = analyzeSitemapXmlHygiene(`<urlset>${variedXml}</urlset>`, now);
    expect(variedReport.suspiciousLastmod).toBeNull();
  });

  test('flags over-limit URL counts and hreflang anomalies', () => {
    const xml = `<urlset xmlns:xhtml="http://www.w3.org/1999/xhtml">
      <url>
        <loc>https://example.com/en/pricing</loc>
        <xhtml:link rel="alternate" hreflang="es" href="/es/pricing" />
        <xhtml:link rel="alternate" hreflang="es" href="https://example.com/es/pricing" />
      </url>
    </urlset>`;
    const report = analyzeSitemapXmlHygiene(xml);
    expect(report.hreflangIssues.map((i) => i.reason).sort()).toEqual([
      'duplicate_hreflang',
      'missing_self',
      'non_absolute',
    ]);
    expect(report.overLimit).toBe(false);

    const overFindings = buildSitemapHygieneFindings({
      sitemapUrl: 'https://example.com/sitemap.xml',
      xmlReports: [
        {
          urlCount: SITEMAP_MAX_URLS + 1,
          byteLength: 1000,
          overLimit: true,
          overLimitReason: 'url_count',
          suspiciousLastmod: null,
          hreflangIssues: [],
        },
      ],
      robotsBlockedUrls: [],
      inspection: { noindexUrls: [], non200Urls: [], canonicalMismatchUrls: [] },
    });
    expect(overFindings.some((f) => f.id === 'sitemap-over-limit')).toBe(true);
  });

  test('detects robots-blocked sitemap URLs', () => {
    const blocked = findRobotsBlockedSitemapUrls(
      ['https://example.com/pricing', 'https://example.com/admin/panel'],
      'User-agent: *\nDisallow: /admin/',
      (_txt, path) => !path.startsWith('/admin/'),
    );
    expect(blocked).toEqual(['https://example.com/admin/panel']);
  });

  test('inspects sampled URLs for X-Robots-Tag noindex, meta noindex, redirects, non-200, and canonical mismatch', async () => {
    const urls = [
      'https://example.com/ok',
      'https://example.com/meta-noindex',
      'https://example.com/header-noindex',
      'https://example.com/redirect',
      'https://example.com/missing',
      'https://example.com/canonical-mismatch',
    ];
    const inspection = await inspectSampledSitemapUrls(urls, async (url) => {
      if (url.endsWith('/ok')) {
        return {
          finalUrl: url,
          status: 200,
          ok: true,
          body: '<html><head><link rel="canonical" href="https://example.com/ok"></head></html>',
        };
      }
      if (url.endsWith('/meta-noindex')) {
        return {
          finalUrl: url,
          status: 200,
          ok: true,
          body: '<html><head><meta name="robots" content="noindex, follow"></head></html>',
        };
      }
      if (url.endsWith('/header-noindex')) {
        return {
          finalUrl: url,
          status: 200,
          ok: true,
          xRobotsTag: 'noindex',
          body: '<html></html>',
        };
      }
      if (url.endsWith('/redirect')) {
        return {
          finalUrl: 'https://example.com/new-page',
          status: 200,
          firstHopStatus: 301,
          ok: true,
          body: '<html></html>',
        };
      }
      if (url.endsWith('/missing')) {
        return { finalUrl: url, status: 404, ok: false, body: '' };
      }
      return {
        finalUrl: url,
        status: 200,
        ok: true,
        body: '<html><head><link rel="canonical" href="https://example.com/other"></head></html>',
      };
    });

    expect(inspection.noindexUrls).toEqual([
      {
        url: 'https://example.com/meta-noindex',
        source: 'meta',
        directive: 'robots: noindex, follow',
      },
      {
        url: 'https://example.com/header-noindex',
        source: 'x-robots-tag',
        directive: 'noindex',
      },
    ]);
    expect(inspection.non200Urls).toEqual([
      {
        url: 'https://example.com/redirect',
        status: 301,
        redirectedTo: 'https://example.com/new-page',
      },
      { url: 'https://example.com/missing', status: 404 },
    ]);
    expect(inspection.canonicalMismatchUrls).toEqual([
      {
        url: 'https://example.com/canonical-mismatch',
        canonical: 'https://example.com/other',
      },
    ]);

    const findings = buildSitemapHygieneFindings({
      sitemapUrl: 'https://example.com/sitemap.xml',
      xmlReports: [],
      robotsBlockedUrls: ['https://example.com/admin'],
      inspection,
    });
    expect(findings.map((f) => f.id).sort()).toEqual([
      'sitemap-robots-blocked',
      'sitemap-url-canonical-mismatch',
      'sitemap-url-noindex',
      'sitemap-url-non-200',
    ]);
  });

  test('selectStratifiedSitemapSample spreads picks evenly across sitemap', () => {
    const urls = Array.from({ length: 100 }, (_, i) => `https://example.com/p-${i}`);
    const sample = selectStratifiedSitemapSample(urls, 8);
    expect(sample).toHaveLength(8);
    expect(sample[0]).toBe('https://example.com/p-0');
    expect(sample[7]).toBe('https://example.com/p-99');
  });

  test('handles truncated sitemaps, declared >50MB content-length, bot-scoped X-Robots-Tag, trailing slash canonical mismatch, and long detail clamping', async () => {
    const now = new Date('2026-12-29T10:00:00Z');
    const identicalToday = Array.from(
      { length: 10 },
      (_, i) => `<url><loc>https://example.com/p-${i}</loc><lastmod>2026-12-29</lastmod></url>`,
    ).join('');

    // Truncated sitemap skips fake-lastmod certainty and emits sitemap-truncated.
    const truncReport = analyzeSitemapXmlHygiene(`<urlset>${identicalToday}</urlset>`, now, {
      truncated: true,
    });
    expect(truncReport.truncated).toBe(true);
    expect(truncReport.overLimit).toBe(false);
    expect(truncReport.suspiciousLastmod).toBeNull();
    const truncFindings = buildSitemapHygieneFindings({
      sitemapUrl: 'https://example.com/sitemap.xml',
      xmlReports: [truncReport],
      robotsBlockedUrls: [],
      inspection: { noindexUrls: [], non200Urls: [], canonicalMismatchUrls: [] },
    });
    expect(truncFindings.some((f) => f.id === 'sitemap-truncated')).toBe(true);

    // Declared Content-Length > 50MB flags sitemap-over-limit even on truncated body.
    const giantReport = analyzeSitemapXmlHygiene('<urlset></urlset>', now, {
      truncated: true,
      contentLength: 55 * 1024 * 1024,
    });
    expect(giantReport.overLimit).toBe(true);
    expect(giantReport.overLimitReason).toBe('byte_size');

    // Bot-scoped bingbot: noindex must NOT trigger Google noindex finding; trailing slash mismatch IS caught.
    const inspection = await inspectSampledSitemapUrls(
      ['https://example.com/bing-only', 'https://example.com/docs'],
      async (url) => {
        if (url.endsWith('/bing-only')) {
          return {
            finalUrl: url,
            status: 200,
            ok: true,
            xRobotsTag: 'bingbot: noindex',
            body: '<html></html>',
          };
        }
        return {
          finalUrl: url,
          status: 200,
          ok: true,
          body: '<html><head><link rel="canonical" href="https://example.com/docs/"></head></html>',
        };
      },
    );
    expect(inspection.noindexUrls).toEqual([]);
    expect(inspection.canonicalMismatchUrls).toEqual([
      { url: 'https://example.com/docs', canonical: 'https://example.com/docs/' },
    ]);

    // Pathologically long URLs are clamped below snapshot schema caps (4000 / 2048).
    const longUrl = `https://example.com/${'a'.repeat(2500)}`;
    const clampedFindings = buildSitemapHygieneFindings({
      sitemapUrl: 'https://example.com/sitemap.xml',
      xmlReports: [],
      robotsBlockedUrls: [longUrl, longUrl],
      inspection: { noindexUrls: [], non200Urls: [], canonicalMismatchUrls: [] },
    });
    expect(clampedFindings[0]!.detail.length).toBeLessThanOrEqual(3900);
    expect((clampedFindings[0]!.pageUrl ?? '').length).toBeLessThanOrEqual(2048);
  });
});
