import type { EmailChannel, EmailConnection } from '@/ui/query-options';

/**
 * Extracts the local-part prefix from a full email address, matching how the
 * channel form stores the editable portion of a route address. Mirrors the
 * inline helper previously defined inside {@link EmailChannelPanel}.
 */
export function localPartFromAddress(value: string): string {
  return value.trim().split('@')[0]?.toLowerCase() ?? '';
}

export type ChannelFormDefaults = {
  connectionUid: string;
  localPart: string;
  accountId: string;
  zoneId: string;
};

/**
 * Derives the editable channel form fields ({@link ChannelFormDefaults}) from a
 * persisted channel. This is the single source of truth for re-syncing the form
 * back to the channel, used both by the channel-change resync effect and by
 * the "Cancel" button so a cancelled edit can never leave stale form state
 * behind (which would otherwise force a reconfigure PUT on the next review).
 */
export function channelFormDefaultsFromChannel(
  channel: EmailChannel | null,
  selectableConnections: EmailConnection[],
): ChannelFormDefaults {
  if (!channel) {
    return { connectionUid: '', localPart: '', accountId: '', zoneId: '' };
  }
  const connection = selectableConnections.find(
    (item) => item.connection_uid === channel.connection_uid,
  );
  return {
    connectionUid: connection?.connection_uid ?? '',
    localPart: localPartFromAddress(channel.address),
    accountId: channel.provider_resource?.accountId ?? '',
    zoneId: channel.provider_resource?.zoneId ?? '',
  };
}

/**
 * Pure form of the {@link EmailChannelPanel} `formMatchesChannel` flag. Returns
 * `true` when the editable form state exactly matches the persisted channel,
 * i.e. there is no pending reconfiguration to PUT. The review mutation gates its
 * PUT on `!formMatchesChannel`, so a stale form that returns `false` after a
 * cancelled edit is what silently fires a primary reconfigure.
 */
export function channelFormMatchesChannel(input: {
  channel: EmailChannel | null;
  connections: EmailConnection[];
  selectableConnections: EmailConnection[];
  connectionUid: string;
  localPart: string;
  siteDomain: string;
  accountId: string;
  zoneId: string;
}): boolean {
  const {
    channel,
    connections,
    selectableConnections,
    connectionUid,
    localPart,
    siteDomain,
    accountId,
    zoneId,
  } = input;
  if (!channel) return false;
  const channelConnection =
    connections.find((connection) => connection.connection_uid === channel.connection_uid) ?? null;
  const selectedConnection =
    selectableConnections.find((connection) => connection.connection_uid === connectionUid) ?? null;
  const isCloudflare = selectedConnection?.provider === 'cloudflare_email';
  const address = `${localPart.trim().toLowerCase()}@${siteDomain.toLowerCase()}`;
  return Boolean(
    channelConnection?.connection_uid === connectionUid &&
    channel.address === address.trim().toLowerCase() &&
    (!isCloudflare ||
      (channel.provider_resource?.accountId === accountId &&
        channel.provider_resource?.zoneId === zoneId)),
  );
}
