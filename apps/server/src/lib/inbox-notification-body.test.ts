import { describe, expect, it } from 'bun:test';

import {
  htmlToText,
  NOTIFICATION_BODY_MAX_CHARS,
  notificationAttachmentNames,
  notificationBody,
  stripQuotedHistory,
} from '@/lib/inbox-notification-body';

const strip = (text: string) => stripQuotedHistory(text).text;

describe('stripQuotedHistory', () => {
  it('drops Gmail attribution and quotes, including the wrapped form', () => {
    expect(
      strip(
        'Sounds good, send it.\n\nOn Tue, Nov 18, 2026 at 9:00 AM Ops <ops@x.com> wrote:\n> old',
      ),
    ).toBe('Sounds good, send it.');
    expect(
      strip(
        'Yes please.\n\nOn Tue, Nov 18, 2026 at 9:00 AM Very Long Name\n<ops@x.com> wrote:\n> old',
      ),
    ).toBe('Yes please.');
    expect(stripQuotedHistory('Hi\n> old').stripped).toBe(true);
  });

  it('keeps inline answers written between quoted lines', () => {
    expect(
      strip(
        'Thanks for the update.\n\nOn Monday, Ops wrote:\n> Can those ship Friday?\nYes, we can ship those Friday.\n> And the colour?\nBlack, please.',
      ),
    ).toBe('Thanks for the update.\n\nYes, we can ship those Friday.\nBlack, please.');
  });

  it('cuts unquoted Outlook and Feishu header blocks', () => {
    expect(
      strip('Attached.\n\nFrom: Ops <ops@x.com>\nSent: Monday\nTo: a@b.co\nSubject: Re: x\n\nold'),
    ).toBe('Attached.');
    expect(
      strip(
        '收到，谢谢。\n\n发件人: 客服 <ops@x.com>\n发送时间: 2026年11月19日\n主题: 报价\n旧内容',
      ),
    ).toBe('收到，谢谢。');
    expect(strip('好的\n\n在 2026年11月19日 10:53，R PLAY FAB 写道：\n> 旧内容')).toBe('好的');
  });

  it('keeps a body line that merely starts with "From:"', () => {
    expect(strip('Hi\nFrom: our side we need 200 units.\nThanks')).toBe(
      'Hi\nFrom: our side we need 200 units.\nThanks',
    );
  });

  it('falls back to the original when everything is quoted', () => {
    expect(stripQuotedHistory('> only quoted')).toEqual({ text: '> only quoted', stripped: false });
  });
});

describe('notificationBody', () => {
  it('converts HTML-only mail, decodes entities, and drops blockquotes', () => {
    const result = notificationBody({
      html: '<p>Price &amp; lead time?</p><p>Thanks&#33;</p><blockquote>old <blockquote>older</blockquote></blockquote>',
    });
    expect(result.body).toBe('Price & lead time?\nThanks!');
    expect(result.historyStripped).toBe(true);
    expect(htmlToText('<style>.a{}</style>Hi')).toBe('Hi');
  });

  it('caps very long bodies by code point and never splits an emoji', () => {
    const result = notificationBody({ text: '😀'.repeat(NOTIFICATION_BODY_MAX_CHARS + 5) });
    expect(result.truncated).toBe(true);
    expect(Array.from(result.body)).toHaveLength(NOTIFICATION_BODY_MAX_CHARS);
    expect(result.body.endsWith('😀')).toBe(true);
  });
});

describe('notificationAttachmentNames', () => {
  it('uses MIME disposition first, Content-ID only for legacy rows', () => {
    expect(
      notificationAttachmentNames([
        { filename: 'part.step', content_id: '<cid1>', disposition: 'attachment' },
        { filename: 'logo.png', content_id: null, disposition: 'inline' },
        { filename: 'legacy.pdf', content_id: null, disposition: null },
        { filename: 'sig.png', content_id: '<sig>' },
        { filename: null, disposition: 'attachment' },
      ]),
    ).toEqual(['part.step', 'legacy.pdf']);
  });

  it('ignores malformed attachment json', () => {
    expect(notificationAttachmentNames(null)).toEqual([]);
    expect(notificationAttachmentNames([{ filename: 3 }, 'x'])).toEqual([]);
  });
});
