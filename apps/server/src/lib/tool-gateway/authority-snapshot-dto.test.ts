import { describe, expect, test } from 'bun:test';
import { mapAuthoritySnapshotRow } from './authority-snapshot-dto';

describe('mapAuthoritySnapshotRow', () => {
  test('maps broken target verification metadata, diagnostics, and defaults safely', () => {
    const mapped = mapAuthoritySnapshotRow({
      weekStart: '2026-12-07T00:00:00.000Z',
      referringDomains: 100,
      referringMainDomains: 90,
      dofollowReferringDomains: 60,
      newReferringDomains: 5,
      lostReferringDomains: 1,
      backlinks: 500,
      brokenBacklinks: 1,
      rank: 200,
      spamScore: 10,
      topTargets: [],
      fetchedAt: '2026-12-11T07:31:51.789Z',
      summary: {
        domainRating: 43,
        ahrefsRank: 1293461,
        brokenTargetsVerifiedAt: '2026-12-11T08:15:00.000Z',
        brokenTargets: [
          {
            url: 'https://piapi.ai/docs/hailuo-api/hailuo-director-mode',
            sourceUrl: 'https://hailuoai.video/a',
            sourceDomain: 'hailuoai.video',
            statusCode: 403,
          },
        ],
        resolvedBrokenTargets: [
          {
            url: 'https://piapi.ai/docs/unified-api-schema/get-task',
            sourceUrl: 'https://toolswitch.dev/a',
            sourceDomain: 'toolswitch.dev',
            statusCode: 403,
          },
        ],
        brokenTargetDiagnostics: {
          'https://piapi.ai/docs/unified-api-schema/get-task': {
            checkedAt: '2026-12-11T08:15:00.000Z',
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
          },
        },
        topReferringDomains: [],
      },
    });

    expect(mapped.brokenTargetsVerifiedAt).toBe('2026-12-11T08:15:00.000Z');
    expect(mapped.resolvedBrokenTargets).toHaveLength(1);
    expect(
      mapped.brokenTargetDiagnostics['https://piapi.ai/docs/unified-api-schema/get-task'],
    ).toEqual({
      checkedAt: '2026-12-11T08:15:00.000Z',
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
    });

    const legacy = mapAuthoritySnapshotRow({
      weekStart: '2026-11-30T00:00:00.000Z',
      fetchedAt: '2026-12-01T00:00:00.000Z',
      summary: null,
    });
    expect(legacy.brokenTargetsVerifiedAt).toBeNull();
    expect(legacy.resolvedBrokenTargets).toEqual([]);
    expect(legacy.brokenTargetDiagnostics).toEqual({});
  });
});
