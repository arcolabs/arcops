function normalizeGscDomain(value: unknown): string {
  return String(value || '')
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .trim();
}

export function gscPropertyMatchesDomain(siteUrl: unknown, siteDomain: unknown): boolean {
  const target = normalizeGscDomain(siteDomain);
  if (!target || typeof siteUrl !== 'string') return false;
  if (siteUrl.startsWith('sc-domain:')) {
    const propertyDomain = normalizeGscDomain(siteUrl.slice('sc-domain:'.length));
    // A parent domain property includes every sibling subdomain, while a
    // child property does not represent the whole configured site. Without a
    // provider-side tenant ownership primitive, exact host equality is the
    // only fail-closed binding contract.
    return propertyDomain === target;
  }
  return normalizeGscDomain(siteUrl) === target;
}
