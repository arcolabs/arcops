export function workspacePath(slug: string, path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `/w/${encodeURIComponent(slug)}${normalizedPath}`;
}

export function workspaceLegacyDestination(slug: string, path: string): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  if (normalizedPath.startsWith('/w/')) return normalizedPath;
  return workspacePath(slug, normalizedPath);
}
