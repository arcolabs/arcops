import { describe, expect, test } from 'bun:test';

import {
  formatMikaDecisionBlock,
  MIKA_DECISION_CLOSE_TAG,
  MIKA_DECISION_OPEN_TAG,
} from './employee-protocol-types';

describe('inlined employee-protocol types', () => {
  test('formatMikaDecisionBlock validates and wraps card payload', () => {
    const formatted = formatMikaDecisionBlock({
      question: 'Send reply draft?',
      options: [
        {
          label: 'Send reply',
          action: { siteId: 1, sendMailThreadId: 2, sendMailDraftId: 3 },
        },
        { label: 'Hold' },
      ],
      allowCustom: true,
    });

    expect(formatted.startsWith(MIKA_DECISION_OPEN_TAG)).toBe(true);
    expect(formatted.endsWith(MIKA_DECISION_CLOSE_TAG)).toBe(true);
    const jsonText = formatted.slice(
      MIKA_DECISION_OPEN_TAG.length,
      formatted.length - MIKA_DECISION_CLOSE_TAG.length,
    );
    expect(JSON.parse(jsonText)).toEqual({
      question: 'Send reply draft?',
      options: [
        {
          label: 'Send reply',
          action: { siteId: 1, sendMailThreadId: 2, sendMailDraftId: 3 },
        },
        { label: 'Hold' },
      ],
      allowCustom: true,
    });
  });

  test('formatMikaDecisionBlock rejects empty options', () => {
    expect(() =>
      formatMikaDecisionBlock({
        question: 'Empty?',
        options: [],
      }),
    ).toThrow();
  });
});
