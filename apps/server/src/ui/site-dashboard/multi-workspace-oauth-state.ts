import type {
  EmailConnection,
  GscWorkspaceConnection,
  SiteGa4PropertiesPayload,
  SiteGscPropertiesPayload,
} from '@/ui/query-options';

/**
 * Formats a human-readable account label for a workspace Email provider connection,
 * covering both OAuth/API-token Cloudflare accounts and Resend connections.
 */
export function emailConnectionAccountLabel(connection: EmailConnection): string {
  if (
    connection.provider === 'resend' &&
    !connection.account_label &&
    connection.external_account?.label === 'Resend account'
  ) {
    return 'Authorized Resend team';
  }
  const accountsList = connection.accounts ?? connection.external_account?.accounts ?? [];
  const joinedAccounts = accountsList
    .map((account) => account.name)
    .filter(Boolean)
    .join(', ');
  return (
    connection.account_label ||
    connection.external_account?.label ||
    joinedAccounts ||
    connection.provider_account_key ||
    'Connected account'
  );
}

/**
 * Builds a unique option value for a GSC or GA4 property scoped by its owning
 * workspace connection UID so identical property IDs across multiple Google
 * accounts never collide in select menus.
 */
export function encodeGooglePropertyOptionValue(
  propertyKey: string,
  connectionUid?: string | null,
): string {
  return connectionUid ? `${connectionUid}::${propertyKey}` : propertyKey;
}

/**
 * Resolves the active option value for the site's bound GSC property, matching
 * both `siteUrl` and the bound workspace connection when present.
 */
export function resolveBoundGscOptionValue(data: SiteGscPropertiesPayload | undefined): string {
  if (!data?.boundProperty) return '';
  const matched = data.properties.find(
    (prop) =>
      prop.siteUrl === data.boundProperty &&
      (data.boundConnectionUid
        ? prop.connection_uid === data.boundConnectionUid
        : data.boundConnectionId != null
          ? prop.connection_id === data.boundConnectionId
          : true),
  );
  return encodeGooglePropertyOptionValue(
    data.boundProperty,
    matched?.connection_uid ?? data.boundConnectionUid,
  );
}

/**
 * Resolves the active option value for the site's bound GA4 property, matching
 * both `propertyId` and the bound workspace connection when present.
 */
export function resolveBoundGa4OptionValue(data: SiteGa4PropertiesPayload | undefined): string {
  if (!data?.boundProperty?.propertyId) return '';
  const boundUid = data.boundProperty.connection_uid ?? data.boundProperty.connectionUid ?? null;
  const boundConnId =
    data.boundProperty.connection_id ?? data.boundProperty.workspaceConnectionId ?? null;
  const matched = data.ga4Properties.find(
    (prop) =>
      prop.propertyId === data.boundProperty?.propertyId &&
      (boundUid
        ? prop.connection_uid === boundUid
        : boundConnId != null
          ? prop.connection_id === boundConnId
          : true),
  );
  return encodeGooglePropertyOptionValue(
    data.boundProperty.propertyId,
    matched?.connection_uid ?? boundUid,
  );
}

export function workspaceGrantStatusLabel(
  status: GscWorkspaceConnection['status'] | EmailConnection['status'],
): string {
  if (status === 'active') return 'Authorized';
  if (status === 'reconnect_required') return 'Reconnect required';
  if (status === 'revocation_failed') return 'Revocation failed';
  return status.replace(/_/g, ' ');
}
