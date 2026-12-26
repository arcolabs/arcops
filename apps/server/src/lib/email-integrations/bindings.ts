export type V2EmailProviderBinding = {
  connectionUid: string;
  authorizationVersion: number;
  channelUid: string;
  bindingVersion: number;
};

const BINDING_UID_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;

export function v2EmailProviderBindingKey(binding: V2EmailProviderBinding): string {
  return `v2:${binding.connectionUid}:${binding.authorizationVersion}:${binding.channelUid}:${binding.bindingVersion}`;
}

export function parseV2EmailProviderBindingKey(value: string): V2EmailProviderBinding | null {
  const parts = value.split(':');
  if (parts.length !== 5 || parts[0] !== 'v2') return null;
  const [, connectionUid, rawAuthorizationVersion, channelUid, rawBindingVersion] = parts;
  if (!BINDING_UID_PATTERN.test(connectionUid) || !BINDING_UID_PATTERN.test(channelUid))
    return null;
  const authorizationVersion = Number(rawAuthorizationVersion);
  const bindingVersion = Number(rawBindingVersion);
  if (
    !Number.isSafeInteger(authorizationVersion) ||
    authorizationVersion < 1 ||
    !Number.isSafeInteger(bindingVersion) ||
    bindingVersion < 1
  )
    return null;
  return { connectionUid, authorizationVersion, channelUid, bindingVersion };
}

export function emailConnectionMutationLockKey(orgId: string, connectionId: number): string {
  return `email-connection-mutation:${orgId}:${connectionId}`;
}
