export type PageMapping = {
  page_url: string;
  source_paths: string[];
};

export type PageMappingDraft = {
  // Stable React identity for an editable row. Optional so a caller can build a
  // draft without one; it is never serialized (cleanPageMappingDrafts builds
  // fresh {page_url, source_paths} objects, and the wire schema is .strict()).
  key?: string;
  page_url: string;
  source_paths: string;
};

export function canonicalPageUrl(value: string): string {
  try {
    const url = new URL(value);
    if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '');
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return value;
  }
}

export function parseSourcePaths(value: string): string[] {
  return value
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

export function cleanPageMappingDrafts(drafts: PageMappingDraft[]): PageMapping[] {
  const cleaned: PageMapping[] = [];
  const byUrl = new Map<string, PageMapping>();

  for (const draft of drafts) {
    const pageUrl = canonicalPageUrl(draft.page_url.trim());
    const sourcePaths = parseSourcePaths(draft.source_paths);
    if (!pageUrl || sourcePaths.length === 0) continue;

    const existing = byUrl.get(pageUrl);
    if (existing) {
      for (const sourcePath of sourcePaths) {
        if (!existing.source_paths.includes(sourcePath)) existing.source_paths.push(sourcePath);
      }
      continue;
    }

    const mapping = { page_url: pageUrl, source_paths: sourcePaths };
    byUrl.set(pageUrl, mapping);
    cleaned.push(mapping);
  }

  return cleaned;
}

export function replacePageMapping(
  mappings: PageMapping[],
  pageUrl: string,
  sourcePaths: string[],
): PageMapping[] {
  const canonicalUrl = canonicalPageUrl(pageUrl);
  let replaced = false;
  const next = mappings.map((mapping) => {
    if (!replaced && canonicalPageUrl(mapping.page_url) === canonicalUrl) {
      replaced = true;
      return { page_url: canonicalUrl, source_paths: sourcePaths };
    }
    return mapping;
  });

  if (!replaced) next.push({ page_url: canonicalUrl, source_paths: sourcePaths });
  return next;
}
