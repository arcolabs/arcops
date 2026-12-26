import { describe, expect, it } from 'bun:test';
import {
  normalizeIntegrationProvider,
  summarizeIntegrationDoctor,
  unconfiguredIntegrationItem,
} from './readback-contract';

describe('integration agent readback contract', () => {
  it('normalizes the stable CLI provider aliases', () => {
    expect(normalizeIntegrationProvider('search-console')).toBe('google_gsc');
    expect(normalizeIntegrationProvider('gsc')).toBe('google_gsc');
    expect(normalizeIntegrationProvider('bing')).toBe('bing_webmaster');
    expect(normalizeIntegrationProvider('yandex')).toBe('yandex_webmaster');
    expect(normalizeIntegrationProvider('yandex-webmaster')).toBe('yandex_webmaster');
    expect(normalizeIntegrationProvider('github')).toBe('github');
    expect(normalizeIntegrationProvider('stripe')).toBe('stripe');
    expect(normalizeIntegrationProvider('not-a-provider')).toBeNull();
  });

  it('represents GitHub authorization and Site binding as separate states', () => {
    const item = unconfiguredIntegrationItem('github', 'repository_source', 7);
    expect(item.provider).toBe('github');
    expect(item.grant_status).toBe('not_connected');
    expect(item.binding_status).toBe('unconfigured');
    expect(item.manage_url).toBe('/sites/7/integrations/github');
    expect(unconfiguredIntegrationItem('github', 'repository_source').manage_url).toBe(
      '/settings/integrations/github',
    );
  });

  it('returns an explicit safe unconfigured item with no credential material', () => {
    const item = unconfiguredIntegrationItem('email', 'email_send', 7);
    expect(item.grant_status).toBe('not_connected');
    expect(item.effective_route).toEqual({ source: 'none', status: 'unconfigured' });
    expect(item.manage_url).toBe('/sites/7/integrations/email');
    expect(JSON.stringify(item)).not.toMatch(/sk_|whsec_|token|account_id|secret/i);
  });

  it('covers blocked, pending, attention, and ready aggregates', () => {
    const blocked = summarizeIntegrationDoctor('stripe', [
      unconfiguredIntegrationItem('stripe', 'payments'),
    ]);
    expect(blocked.aggregate).toBe('blocked');
    expect(blocked.checks.find((check) => check.code === 'grant_validity')?.status).toBe('fail');

    const base = {
      ...unconfiguredIntegrationItem('email', 'email_send', 7),
      grant_status: 'active' as const,
      binding_status: 'pending' as const,
      grant_uid: 'epc_123',
    };
    expect(summarizeIntegrationDoctor('email', [base], 7).aggregate).toBe('needs_attention');

    const attention = {
      ...base,
      binding_status: 'active' as const,
      effective_route: { source: 'managed' as const, status: 'attention' as const },
      health: { status: 'fail' as const, checked_at: '2026-08-02T00:00:00.000Z' },
      sync_freshness: { status: 'stale' as const, last_sync_at: '2026-07-20T00:00:00.000Z' },
    };
    expect(summarizeIntegrationDoctor('email', [attention], 7).aggregate).toBe('needs_attention');

    const ready = {
      ...base,
      binding_status: 'active' as const,
      effective_route: { source: 'managed' as const, status: 'active' as const },
      health: { status: 'ok' as const, checked_at: '2026-08-02T00:00:00.000Z' },
      sync_freshness: { status: 'fresh' as const, last_sync_at: '2026-08-02T00:00:00.000Z' },
    };
    expect(summarizeIntegrationDoctor('email', [ready], 7).aggregate).toBe('ready');

    const featureDisabled = {
      ...ready,
      effective_route: { source: 'none' as const, status: 'unconfigured' as const },
    };
    expect(summarizeIntegrationDoctor('email', [featureDisabled], 7).aggregate).toBe(
      'needs_attention',
    );

    const stripeClaimMismatch = {
      ...ready,
      provider: 'stripe' as const,
      capability: 'payments' as const,
      effective_route: { source: 'none' as const, status: 'unconfigured' as const },
    };
    expect(summarizeIntegrationDoctor('stripe', [stripeClaimMismatch], 7).aggregate).toBe(
      'needs_attention',
    );
  });

  it('keeps a legacy observed route visible as attention, not configured', () => {
    const item = {
      ...unconfiguredIntegrationItem('email', 'email_receive', 7),
      effective_route: { source: 'legacy_observed' as const, status: 'observed' as const },
      binding_status: 'active' as const,
      last_activity_at: '2026-08-02T00:00:00.000Z',
    };
    const doctor = summarizeIntegrationDoctor('email', [item], 7);
    expect(doctor.aggregate).toBe('needs_attention');
    expect(doctor.site_id).toBe(7);
    expect(doctor.grant_uid).toBeNull();
  });
});
