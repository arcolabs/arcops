import { describe, expect, test } from 'bun:test';

import { EMAIL_HTML_FRAME_SANDBOX } from './email-html-frame';

describe('EmailHtmlFrame sandbox policy', () => {
  test('allows external popups to escape sandbox without granting same-origin or top navigation', () => {
    const tokens = EMAIL_HTML_FRAME_SANDBOX.split(/\s+/).filter(Boolean);
    expect(tokens).toContain('allow-scripts');
    expect(tokens).toContain('allow-popups');
    expect(tokens).toContain('allow-popups-to-escape-sandbox');
    expect(tokens).not.toContain('allow-same-origin');
    expect(tokens).not.toContain('allow-top-navigation');
  });
});
