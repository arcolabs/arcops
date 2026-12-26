import crypto from 'node:crypto';

import type { CloudflareRoutingRule } from './provider-api';

export type ReplaceableCloudflareRuleSnapshot = {
  id: string;
  name: string;
  enabled: boolean;
  matcher: { type: string; field: string; value: string };
  action: { type: string; value: string };
};

export function replaceableCloudflareRuleSnapshot(
  rule: CloudflareRoutingRule,
  address: string,
): ReplaceableCloudflareRuleSnapshot | null {
  const matcher = rule.matchers?.[0];
  const action = rule.actions?.[0];
  const destination = action?.value?.[0];
  if (
    !rule.id ||
    // Cloudflare permits historical rules with an explicitly empty display
    // name. Empty is still a complete, reproducible value for rollback; only
    // an absent/non-string name leaves the prior rule state unknown.
    typeof rule.name !== 'string' ||
    typeof rule.enabled !== 'boolean' ||
    rule.matchers?.length !== 1 ||
    matcher?.type !== 'literal' ||
    matcher.field !== 'to' ||
    matcher.value?.toLowerCase() !== address.toLowerCase() ||
    rule.actions?.length !== 1 ||
    !action?.type ||
    action.value?.length !== 1 ||
    !destination
  )
    return null;
  return {
    id: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    matcher: { type: matcher.type, field: matcher.field, value: matcher.value },
    action: { type: action.type, value: destination },
  };
}

export function cloudflareRuleSnapshotFingerprint(
  snapshot: ReplaceableCloudflareRuleSnapshot,
): string {
  return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

export function arcopsCloudflareRuleSnapshot(
  ruleId: string,
  address: string,
  workerName: string,
): ReplaceableCloudflareRuleSnapshot {
  return {
    id: ruleId,
    name: `Arcops inbox · ${address}`,
    enabled: true,
    matcher: { type: 'literal', field: 'to', value: address },
    action: { type: 'worker', value: workerName },
  };
}
