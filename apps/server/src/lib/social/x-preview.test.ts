import { describe, expect, it } from 'bun:test';
import { renderLarkCard } from '@/lib/events/render/lark';
import { renderSlackMessage } from '@/lib/events/render/slack';
import type { OutboundEnvelope } from '@/lib/events/types';
import {
  explainXThread,
  renderXPostPreview,
  renderXPostPreviewSheet,
  resolveTweetMediaForIndex,
} from './x-preview';

describe('server x-preview (xeet)', () => {
  it('renders a PNG preview and comparison sheet', async () => {
    const { png, report } = await renderXPostPreview(
      {
        text: 'Introducing pixel-perfect X previews in Arcops.',
        authorName: 'Arcops',
        authorHandle: 'arcops_cc',
        authorVerified: true,
      },
      { theme: 'light', width: 390, dpr: 2 },
    );
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50);
    expect(report.size.width).toBe(390);

    const sheetPng = await renderXPostPreviewSheet({
      text: 'Comparison sheet test',
      authorName: 'Arcops',
      authorHandle: 'arcops_cc',
    });
    expect(sheetPng[0]).toBe(0x89);
    expect(sheetPng.byteLength).toBeGreaterThan(png.byteLength);
  });

  it('explains thread layout and resolves per-tweet media', async () => {
    const reports = await explainXThread(['Hook tweet', 'Plug tweet https://arcops.cc']);
    expect(reports).toHaveLength(2);
    expect(reports[1]!.weightedLength).toBeGreaterThan(20);

    const m0 = resolveTweetMediaForIndex(
      {
        mediaUrls: ['https://cdn.arcops.cc/a.png'],
        tweetMedia: [{ tweetIndex: 2, mediaUrls: ['https://cdn.arcops.cc/c.png'] }],
      },
      0,
    );
    expect(m0.mediaUrls).toEqual(['https://cdn.arcops.cc/a.png']);

    const m2 = resolveTweetMediaForIndex(
      {
        mediaUrls: ['https://cdn.arcops.cc/a.png'],
        tweetMedia: [{ tweetIndex: 2, mediaUrls: ['https://cdn.arcops.cc/c.png'] }],
      },
      2,
    );
    expect(m2.mediaUrls).toEqual(['https://cdn.arcops.cc/c.png']);
  });

  it('renders social.draft.ready for Slack (with image block) and Lark (with preview button)', () => {
    const envelope: OutboundEnvelope = {
      id: 'evt_test_social',
      type: 'social.draft.ready',
      api_version: '2026-07-17',
      created_at: new Date('2026-11-16T00:00:00Z'),
      org_id: 'org_1',
      site: { id: 7, domain: 'arcops.cc' },
      data: {
        post_uid: 'xpost_123',
        handle: 'arcops_cc',
        tweet_count: 3,
        has_show_more: false,
        snippet: 'Hook tweet here',
        preview_url: 'https://cdn.arcops.cc/chat/7/preview.png',
      },
    };

    const slack = renderSlackMessage(envelope);
    expect(slack.text).toContain('Mika prepared an X draft');
    expect(slack.blocks.some((b) => b.type === 'image')).toBe(true);

    const lark = renderLarkCard(envelope) as {
      card: { elements: Array<{ tag: string; actions?: Array<{ url: string }> }> };
    };
    const actions = lark.card.elements.find((e) => e.tag === 'action')?.actions ?? [];
    expect(actions.some((a) => a.url === 'https://cdn.arcops.cc/chat/7/preview.png')).toBe(true);
  });
});
