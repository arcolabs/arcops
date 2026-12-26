import { describe, expect, test } from 'bun:test';
import {
  checkHtmlStaticReadiness,
  parseRobotsTxtForBots,
  runGeoReadinessProbeForDomain,
  validateLlmsTxtResponse,
} from './readiness';

describe('geo/readiness', () => {
  test('parses robots.txt respecting specific bot rules over wildcard', () => {
    const robots = [
      'User-agent: *',
      'Allow: /',
      'User-agent: GPTBot',
      'Disallow: /',
      'User-agent: OAI-SearchBot',
      'Allow: /',
    ].join('\n');
    const out = parseRobotsTxtForBots(robots, ['GPTBot', 'OAI-SearchBot', 'PerplexityBot']);
    expect(out.GPTBot).toBe(false);
    expect(out['OAI-SearchBot']).toBe(true);
    expect(out.PerplexityBot).toBe(true);
  });

  test('detects SPA HTML fallback and valid markdown in llms.txt', () => {
    expect(
      validateLlmsTxtResponse({
        status: 200,
        location: null,
        contentType: 'text/html; charset=utf-8',
        cfMitigated: '',
        body: '<!doctype html><html><body>SPA</body></html>',
      }),
    ).toMatchObject({ valid: false, issue: 'html_spa_fallback' });

    expect(
      validateLlmsTxtResponse({
        status: 200,
        location: null,
        contentType: 'text/markdown; charset=utf-8',
        cfMitigated: '',
        body: '# ExampleApp\n\n> Unified API docs\n- [Docs](https://partner.example.com/docs)',
      }),
    ).toMatchObject({ valid: true, issue: null });
  });

  test('checks static HTML body and machine-readable dates', () => {
    const rich = `<html><head><meta property="article:published_time" content="2026-12-01"></head><body><main>${'Hello world '.repeat(20)}</main></body></html>`;
    expect(checkHtmlStaticReadiness(rich)).toEqual({ staticHtmlOk: true, dateMetadataOk: true });
    expect(checkHtmlStaticReadiness('<html><body><div id="root"></div></body></html>')).toEqual({
      staticHtmlOk: false,
      dateMetadataOk: false,
    });
  });

  test('flags robots vs WAF 403 mismatch on critical AI search bots', async () => {
    const res = await runGeoReadinessProbeForDomain('example.com', {
      requester: async (url, opts) => {
        if (url.pathname === '/robots.txt') {
          return {
            status: 200,
            location: null,
            contentType: 'text/plain',
            cfMitigated: '',
            body: 'User-agent: *\nAllow: /\n',
          };
        }
        if (url.pathname === '/llms.txt') {
          return {
            status: 200,
            location: null,
            contentType: 'text/plain',
            cfMitigated: '',
            body: '# Example\n',
          };
        }
        if (opts.userAgent.includes('OAI-SearchBot')) {
          return {
            status: 403,
            location: null,
            contentType: 'text/html',
            cfMitigated: 'challenge',
            body: 'blocked',
          };
        }
        return {
          status: 200,
          location: null,
          contentType: 'text/html',
          cfMitigated: '',
          body: `<html><body>${'Content '.repeat(30)}</body></html>`,
        };
      },
    });
    expect(res.summaryStatus).toBe('critical');
    expect(res.wafMismatchBots).toContain('OAI-SearchBot');
    expect(res.llmsTxtValid).toBe(true);
  });
});
