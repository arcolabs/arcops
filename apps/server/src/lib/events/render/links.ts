import type { OutboundEnvelope } from '../types';
import { resolveRuntimeOrigin } from '@/ui/runtime-origin';

export function getWebBase(): string {
  return resolveRuntimeOrigin();
}

function parsePositiveId(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null;
}

function resolveOrgSlug(
  orgSlugOrEnvelope: string | Pick<OutboundEnvelope, 'org_slug'> | undefined,
): string {
  const rawSlug =
    typeof orgSlugOrEnvelope === 'string' ? orgSlugOrEnvelope : orgSlugOrEnvelope?.org_slug;
  return typeof rawSlug === 'string' ? rawSlug.trim() : '';
}

/** Build the Arcops Web URL for an inbox thread, preferring direct /w/<slug>/inbox when org_slug is present. */
export function inboxThreadUrl(
  orgSlugOrEnvelope: string | Pick<OutboundEnvelope, 'org_slug'> | undefined,
  siteId: number,
  threadId: number,
  draftIdRaw?: unknown,
): string {
  const webBase = getWebBase();
  const slug = resolveOrgSlug(orgSlugOrEnvelope);
  const draftId = parsePositiveId(draftIdRaw);
  const draftPart = draftId ? `&draft=${draftId}` : '';
  if (slug) {
    return `${webBase}/w/${encodeURIComponent(slug)}/inbox?site=${siteId}&mailThread=${threadId}${draftPart}`;
  }
  return `${webBase}/sites/${siteId}/mail?mailThread=${threadId}${draftPart}`;
}

/** Build the Arcops Web Overview approval card URL for a pending draft notification card. */
export function inboxDraftApprovalUrl(
  orgSlugOrEnvelope: string | Pick<OutboundEnvelope, 'org_slug'> | undefined,
  siteId: number,
  threadId: number,
  draftIdRaw: unknown,
): string {
  const webBase = getWebBase();
  const slug = resolveOrgSlug(orgSlugOrEnvelope);
  const draftId = parsePositiveId(draftIdRaw);
  if (slug && draftId) {
    return `${webBase}/w/${encodeURIComponent(slug)}/overview?approval=${draftId}`;
  }
  return inboxThreadUrl(orgSlugOrEnvelope, siteId, threadId, draftIdRaw);
}

/** Build the Arcops Web URL for an Ops Issue on the workspace Overview page. */
export function opsIssueUrl(
  orgSlugOrEnvelope: string | Pick<OutboundEnvelope, 'org_slug'> | undefined,
  issueIdRaw: unknown,
  siteId?: number | null,
): string {
  const webBase = getWebBase();
  const rawSlug =
    typeof orgSlugOrEnvelope === 'string' ? orgSlugOrEnvelope : orgSlugOrEnvelope?.org_slug;
  const slug = typeof rawSlug === 'string' ? rawSlug.trim() : '';
  const issueId = parsePositiveId(issueIdRaw);
  if (slug) {
    return issueId
      ? `${webBase}/w/${encodeURIComponent(slug)}/overview?issue=${issueId}`
      : `${webBase}/w/${encodeURIComponent(slug)}/overview`;
  }
  if (siteId && parsePositiveId(siteId)) {
    return issueId ? `${webBase}/sites/${siteId}?issue=${issueId}` : `${webBase}/sites/${siteId}`;
  }
  return webBase;
}
