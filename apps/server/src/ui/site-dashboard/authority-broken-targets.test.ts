import { describe, expect, test } from 'bun:test';
import {
  buildBrokenTargetsCsv,
  formatBrokenTargetDiagnosticsText,
  formatBrokenTargetStatusLabel,
  formatRedirectChainSummary,
  formatUtcTimestamp,
  groupBrokenTargets,
} from './authority-broken-targets';
import type { BrokenTargetItem, BrokenTargetProbeDiagnostic } from './authority-query';

describe('authority-broken-targets helpers', () => {
  test('groups duplicate referring links by target URL and separates resolved rows', () => {
    const activeRows: BrokenTargetItem[] = [
      {
        url: 'https://piapi.ai/docs/hailuo-api/hailuo-director-mode',
        sourceUrl: 'https://hailuoai.video/a',
        sourceDomain: 'hailuoai.video',
        statusCode: 403,
      },
      {
        url: 'https://api.piapi.ai/api/v1/task',
        sourceUrl: 'https://n8nworkflows.xyz/w/1',
        sourceDomain: 'n8nworkflows.xyz',
        statusCode: 404,
      },
      {
        url: 'https://api.piapi.ai/api/v1/task',
        sourceUrl: 'https://n8nworkflows.xyz/w/2',
        sourceDomain: 'n8nworkflows.xyz',
        statusCode: 404,
      },
      {
        url: 'https://api.piapi.ai/api/v1/task',
        sourceUrl: 'https://community.n8n.io/t/1',
        sourceDomain: 'community.n8n.io',
        statusCode: 404,
      },
    ];

    const resolvedRows: BrokenTargetItem[] = [
      {
        url: 'https://piapi.ai/docs/unified-api-schema/get-task',
        sourceUrl: 'https://toolswitch.dev/zh/1',
        sourceDomain: 'toolswitch.dev',
        statusCode: 403,
      },
      {
        url: 'https://piapi.ai/docs/unified-api-schema/get-task',
        sourceUrl: 'https://toolswitch.dev/en/2',
        sourceDomain: 'toolswitch.dev',
        statusCode: 403,
      },
    ];

    const diagnostics: Record<string, BrokenTargetProbeDiagnostic> = {
      'https://piapi.ai/docs/hailuo-api/hailuo-director-mode': {
        checkedAt: '2026-12-11T07:31:51.789Z',
        method: 'HEAD',
        statusCode: 403,
        finalUrl: 'https://piapi.ai/docs/hailuo-api/generate-video',
        redirectChain: [
          {
            url: 'https://piapi.ai/docs/hailuo-api/hailuo-director-mode',
            statusCode: 301,
            location: 'https://piapi.ai/docs/hailuo-api/generate-video',
          },
        ],
        headers: {
          cfRay: 'a682731078a3649b-SEA',
          xWaf: 'forbidden',
          retryAfter: '30',
          server: 'cloudflare',
        },
        error: null,
      },
      'https://piapi.ai/docs/unified-api-schema/get-task': {
        checkedAt: '2026-12-11T08:00:00.000Z',
        method: 'HEAD',
        statusCode: 200,
        finalUrl: 'https://piapi.ai/docs/unified-api-schema',
        redirectChain: [
          {
            url: 'https://piapi.ai/docs/unified-api-schema/get-task',
            statusCode: 301,
            location: 'https://piapi.ai/docs/unified-api-schema',
          },
        ],
        headers: {
          cfRay: 'a683fd37e96ae486-SEA',
          xWaf: null,
          retryAfter: null,
          server: 'cloudflare',
        },
        error: null,
      },
    };

    const groups = groupBrokenTargets(activeRows, resolvedRows, diagnostics);
    expect(groups).toHaveLength(3);

    expect(groups[0]).toMatchObject({
      url: 'https://api.piapi.ai/api/v1/task',
      state: 'active',
      category: '404',
      statusCode: 404,
      sourceCount: 3,
      sourceDomains: [
        { domain: 'n8nworkflows.xyz', count: 2 },
        { domain: 'community.n8n.io', count: 1 },
      ],
    });

    expect(groups[1]).toMatchObject({
      url: 'https://piapi.ai/docs/hailuo-api/hailuo-director-mode',
      state: 'active',
      category: '403',
      statusCode: 403,
      sourceCount: 1,
    });

    expect(groups[2]).toMatchObject({
      url: 'https://piapi.ai/docs/unified-api-schema/get-task',
      state: 'resolved',
      category: 'resolved',
      statusCode: 200,
      sourceCount: 2,
    });

    expect(formatUtcTimestamp('2026-12-11T07:31:51.789Z')).toBe('2026-12-11 07:31:51 UTC');
    expect(formatRedirectChainSummary(groups[2]?.diagnostic)).toBe(
      '301 -> https://piapi.ai/docs/unified-api-schema -> HTTP 200',
    );

    const text = formatBrokenTargetDiagnosticsText(groups[1]!);
    expect(text).toContain('Checked at (UTC): 2026-12-11 07:31:51 UTC');
    expect(text).toContain('Request method: HEAD');
    expect(text).toContain('CF-Ray: a682731078a3649b-SEA');
    expect(text).toContain('X-WAF: forbidden');
    expect(text).toContain('Retry-After: 30');
    expect(text).not.toContain('—');
  });

  test('exports CSV with quoting and spreadsheet formula neutralization', () => {
    const groups = groupBrokenTargets(
      [
        {
          url: 'https://piapi.ai/docs/test',
          sourceUrl: 'https://src.com/1',
          sourceDomain: '=HYPERLINK("http://evil")',
          statusCode: 403,
        },
      ],
      [],
      {
        'https://piapi.ai/docs/test': {
          checkedAt: '2026-12-11T08:00:00.000Z',
          method: 'GET',
          statusCode: 403,
          finalUrl: 'https://piapi.ai/docs/test',
          redirectChain: [],
          headers: {
            cfRay: '+abc-123',
            xWaf: 'forbidden, strict',
            retryAfter: '60',
            server: 'cloudflare',
          },
          error: null,
        },
      },
    );

    const csv = buildBrokenTargetsCsv(groups);
    const lines = csv.split('\r\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('checked_at_utc,method,final_url,redirect_chain,cf_ray,x_waf');
    expect(lines[1]).toContain("'+abc-123");
    expect(lines[1]).toContain('"forbidden, strict"');
    expect(lines[1]).toContain('"\'=HYPERLINK(""http://evil"") (1)"');
  });

  test('does not surface historical broken status codes on legacy resolved targets without diagnostics', () => {
    const groups = groupBrokenTargets(
      [],
      [
        {
          url: 'https://piapi.ai/docs/llm-api',
          sourceUrl: 'https://skillmd.com/a',
          sourceDomain: 'skillmd.com',
          statusCode: 403,
        },
      ],
      {},
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]?.statusCode).toBeNull();
    expect(formatBrokenTargetStatusLabel(groups[0]!)).toBe('Resolved');
  });
});
