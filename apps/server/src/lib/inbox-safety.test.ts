import { describe, expect, test } from 'bun:test';
import vectors from './inbox-safety-vectors.json';
import {
  checkInboxOutboundSafety,
  htmlToSafetyScanText,
  type CheckInboxOutboundSafetyInput,
} from './inbox-safety';

interface SafetyVector {
  name: string;
  input: CheckInboxOutboundSafetyInput;
  expect: {
    blocked: boolean;
    requiredFlags?: string[];
    forbiddenFlags?: string[];
  };
}

describe('inbox-safety shared vectors', () => {
  for (const vec of vectors as SafetyVector[]) {
    test(vec.name, () => {
      const result = checkInboxOutboundSafety(vec.input);
      expect(result.blocked).toBe(vec.expect.blocked);
      expect(result.ok).toBe(!vec.expect.blocked);
      for (const code of vec.expect.requiredFlags ?? []) {
        expect(result.safetyFlags).toContain(code);
      }
      for (const code of vec.expect.forbiddenFlags ?? []) {
        expect(result.safetyFlags).not.toContain(code);
      }
    });
  }

  test('supports explicit allowedSupportEmails in addition to siteDomain', () => {
    const res = checkInboxOutboundSafety({
      body: 'Contact help@exampleorg.dev for billing.',
      channel: 'telegram',
      visibility: 'public_group',
      siteDomain: 'clipforge.example.com',
      allowedSupportEmails: ['help@exampleorg.dev'],
    });
    expect(res.blocked).toBe(false);
    expect(res.safetyFlags).toEqual([]);
  });

  test('normalizes leading @ in tgUsername', () => {
    const res = checkInboxOutboundSafety({
      body: '@alice_dev Try refreshing your session.',
      channel: 'telegram',
      visibility: 'public_group',
      tgUsername: '@Alice_Dev',
    });
    expect(res.blocked).toBe(false);
  });

  test('allows thread author and site own support bot handle in public_group while still blocking third-party handles', () => {
    const allowedRes = checkInboxOutboundSafety({
      body: 'Hi @FabianBeas, please DM @exampleapp_ai_support_bot with your workspace details.',
      channel: 'telegram',
      visibility: 'public_group',
      siteDomain: 'partner.example.com',
      tgUsername: 'FabianBeas',
      allowedTgHandles: ['@exampleapp_ai_support_bot'],
    });
    expect(allowedRes.blocked).toBe(false);
    expect(allowedRes.safetyFlags).toEqual([]);

    const fallbackAuthorRes = checkInboxOutboundSafety({
      body: 'Hi @FabianBeas, please DM @exampleapp_ai_support_bot.',
      channel: 'telegram',
      visibility: 'public_group',
      siteDomain: 'partner.example.com',
      tgUsername: null,
      allowedTgHandles: ['FabianBeas', 'exampleapp_ai_support_bot'],
    });
    expect(fallbackAuthorRes.blocked).toBe(false);

    const thirdPartyBlocked = checkInboxOutboundSafety({
      body: 'Hi @FabianBeas, @some_other_user also saw this — DM @exampleapp_ai_support_bot.',
      channel: 'telegram',
      visibility: 'public_group',
      siteDomain: 'partner.example.com',
      tgUsername: 'FabianBeas',
      allowedTgHandles: ['exampleapp_ai_support_bot'],
    });
    expect(thirdPartyBlocked.blocked).toBe(true);
    expect(thirdPartyBlocked.safetyFlags).toEqual(['third_party_handle_in_public_group']);
  });

  test('htmlToSafetyScanText preserves block line breaks and <hr> dividers to catch HTML-only internal notes', () => {
    const res = checkInboxOutboundSafety({
      body: htmlToSafetyScanText(
        '<p>Thanks for writing in.</p><p>Internal notes: Do not refund yet.</p>',
      ),
      channel: 'email',
      visibility: 'private',
    });
    expect(res.blocked).toBe(true);
    expect(res.safetyFlags).toContain('internal_notes_in_body');

    const hrRes = checkInboxOutboundSafety({
      body: htmlToSafetyScanText('<p>Thanks.</p><hr><p>Notes: Do not refund yet.</p>'),
      channel: 'email',
      visibility: 'private',
    });
    expect(hrRes.blocked).toBe(true);
    expect(hrRes.safetyFlags).toContain('internal_notes_in_body');
  });
});
