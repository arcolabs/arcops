type Channel = { address: string | null; bindingKey: string };

// Only an explicit sender on a tenant-managed domain may select an alias.
// Never infer a personal identity from an untrusted inbound To/Cc header.
export async function senderAllowed(
  siteId: number,
  domain: string,
  channel: Channel,
  sender: string,
  active: (siteId: number, address: string) => Promise<boolean>,
) {
  if (channel.address === null) return true; // legacy providers validate their own senders
  const primary = channel.address.toLowerCase();
  const candidate = sender.toLowerCase();
  if (candidate === primary) return true;
  const suffix = '@' + domain.toLowerCase();
  if (
    !channel.bindingKey.startsWith('v2:') ||
    !primary.endsWith(suffix) ||
    !candidate.endsWith(suffix) ||
    !/^[a-z0-9._+-]{1,64}$/.test(candidate.slice(0, -suffix.length))
  )
    return false;
  return active(siteId, candidate);
}

export function normalizeSubject(raw: string | null | undefined): string {
  let s = raw?.trim() ?? '';
  const prefix = /^(re|fwd|fw|回复|回覆|答复)\s*[:：]\s*/i;
  while (prefix.test(s)) s = s.replace(prefix, '');
  return s.trim().toLowerCase();
}
