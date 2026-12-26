// Origin allowlist helpers. Stored on sites.allowed_origins as newline-separated
// origins (e.g. "https://example.com\nhttps://www.example.com"). NULL/empty
// means unrestricted, which keeps existing sites functional until an admin
// explicitly tightens the policy.

export function parseAllowedOrigins(raw) {
  if (!raw) return null;
  const list = raw
    .split(/\r?\n|,/)
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return list.length ? list : null;
}

export function isOriginAllowed(allowedList, requestOrigin) {
  if (!allowedList) return true;
  if (!requestOrigin) return false;
  const normalized = requestOrigin.trim().replace(/\/+$/, '');
  return allowedList.includes(normalized);
}

export function originFromReferer(referer) {
  if (!referer) return null;
  try {
    const u = new URL(referer);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}
