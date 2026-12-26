import { describe, expect, it } from 'bun:test';

import {
  arcopsCloudflareRuleSnapshot,
  cloudflareRuleSnapshotFingerprint,
  replaceableCloudflareRuleSnapshot,
} from './cloudflare-route-replacement';

const address = 'support@example.com';

describe('Cloudflare route replacement safety', () => {
  it('accepts only one exact recipient matcher and one complete action', () => {
    const snapshot = replaceableCloudflareRuleSnapshot(
      {
        id: 'rule-1',
        name: 'Existing route',
        enabled: true,
        matchers: [{ type: 'literal', field: 'to', value: address }],
        actions: [{ type: 'forward', value: ['owner@example.net'] }],
      },
      address,
    );
    expect(snapshot).toEqual({
      id: 'rule-1',
      name: 'Existing route',
      enabled: true,
      matcher: { type: 'literal', field: 'to', value: address },
      action: { type: 'forward', value: 'owner@example.net' },
    });
  });

  it('accepts an explicitly empty Cloudflare rule name', () => {
    const snapshot = replaceableCloudflareRuleSnapshot(
      {
        id: 'rule-1',
        name: '',
        enabled: true,
        matchers: [{ type: 'literal', field: 'to', value: address }],
        actions: [{ type: 'worker', value: ['inbox-ingest'] }],
      },
      address,
    );

    expect(snapshot).toEqual({
      id: 'rule-1',
      name: '',
      enabled: true,
      matcher: { type: 'literal', field: 'to', value: address },
      action: { type: 'worker', value: 'inbox-ingest' },
    });
  });

  it('rejects rules whose replacement would discard undisclosed behavior', () => {
    const base = {
      id: 'rule-1',
      name: 'Existing route',
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: address }],
      actions: [{ type: 'forward', value: ['owner@example.net'] }],
    };
    expect(
      replaceableCloudflareRuleSnapshot(
        {
          ...base,
          matchers: [
            ...base.matchers,
            { type: 'literal', field: 'from', value: 'vip@example.net' },
          ],
        },
        address,
      ),
    ).toBeNull();
    expect(
      replaceableCloudflareRuleSnapshot(
        {
          ...base,
          actions: [...base.actions, { type: 'worker', value: ['another-worker'] }],
        },
        address,
      ),
    ).toBeNull();
    expect(
      replaceableCloudflareRuleSnapshot(
        {
          ...base,
          actions: [{ type: 'forward', value: ['one@example.net', 'two@example.net'] }],
        },
        address,
      ),
    ).toBeNull();
    expect(replaceableCloudflareRuleSnapshot({ ...base, name: undefined }, address)).toBeNull();
    expect(replaceableCloudflareRuleSnapshot({ ...base, enabled: undefined }, address)).toBeNull();
  });

  it('changes the fingerprint when any confirmed rule behavior changes', () => {
    const first = replaceableCloudflareRuleSnapshot(
      {
        id: 'rule-1',
        name: 'Existing route',
        enabled: true,
        matchers: [{ type: 'literal', field: 'to', value: address }],
        actions: [{ type: 'forward', value: ['owner@example.net'] }],
      },
      address,
    )!;
    expect(
      cloudflareRuleSnapshotFingerprint({
        ...first,
        action: { ...first.action, value: 'changed@example.net' },
      }),
    ).not.toBe(cloudflareRuleSnapshotFingerprint(first));
  });

  it('fingerprints the complete Arcops post-cutover rule state', () => {
    const target = arcopsCloudflareRuleSnapshot('rule-1', address, 'arcops-inbox-1');
    expect(target).toEqual({
      id: 'rule-1',
      name: `Arcops inbox · ${address}`,
      enabled: true,
      matcher: { type: 'literal', field: 'to', value: address },
      action: { type: 'worker', value: 'arcops-inbox-1' },
    });
    expect(cloudflareRuleSnapshotFingerprint({ ...target, enabled: false })).not.toBe(
      cloudflareRuleSnapshotFingerprint(target),
    );
    expect(cloudflareRuleSnapshotFingerprint({ ...target, name: 'Externally renamed' })).not.toBe(
      cloudflareRuleSnapshotFingerprint(target),
    );
  });
});
