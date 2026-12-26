import { expect, test } from 'bun:test';
import { senderAllowed, normalizeSubject } from './inbox-sender';
const channel = { address: 'support@example.org', bindingKey: 'v2:c:1:s:1' };
test('authorize again at delivery, scoped by site and current alias status', async () => {
  let enabled = true;
  const allowed = (site: number, address: string) =>
    senderAllowed(
      site,
      'example.org',
      channel,
      address,
      async (id, email) => enabled && id === site && id === 1 && email === 'kai@example.org',
    );
  expect(await allowed(1, 'Kai@example.org')).toBe(true);
  expect(await allowed(2, 'kai@example.org')).toBe(false);
  expect(await allowed(1, 'unknown@example.org')).toBe(false);
  enabled = false;
  expect(await allowed(1, 'kai@example.org')).toBe(false);
  expect(await allowed(1, 'support@example.org')).toBe(true);
});
test('forbid cross-domain, platform and malformed overrides even with active aliases', async () => {
  for (const candidate of ['kai@other.org', 'kai@bad@example.org', 'kai\n@example.org'])
    expect(await senderAllowed(1, 'example.org', channel, candidate, async () => true)).toBe(false);
  for (const override of [{ bindingKey: 'platform:resend' }, { address: 'support@other.org' }])
    expect(
      await senderAllowed(
        1,
        'example.org',
        { ...channel, ...override },
        'kai@example.org',
        async () => true,
      ),
    ).toBe(false);
});
test('Chinese replies match the original English or Chinese subject', () => {
  expect(normalizeSubject('回复：Re: 回覆: Hello')).toBe('hello');
  expect(normalizeSubject('回复内容：Hello')).toBe('回复内容：hello');
});
