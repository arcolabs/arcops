import type { IntegrationGrantStatus } from './contracts';

export type OAuthGrantPurpose = 'connect' | 'reauthorize';

export function oauthGrantPurposeForStatus(
  status: IntegrationGrantStatus | null | undefined,
): OAuthGrantPurpose | null {
  if (status == null || status === 'not_connected' || status === 'disconnected') {
    return 'connect';
  }
  if (status === 'reconnect_required') return 'reauthorize';
  return null;
}
