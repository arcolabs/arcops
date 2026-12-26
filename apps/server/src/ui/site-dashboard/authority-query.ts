import { queryOptions } from '@tanstack/react-query';
import { apiFetch } from '@/ui/query-request';

export type BrokenTargetRedirectHop = {
  url: string;
  statusCode: number;
  location: string | null;
};

export type BrokenTargetDiagnosticHeaders = {
  cfRay: string | null;
  xWaf: string | null;
  retryAfter: string | null;
  server: string | null;
};

export type BrokenTargetProbeDiagnostic = {
  checkedAt: string;
  method: 'HEAD' | 'GET';
  statusCode: number | null;
  finalUrl: string | null;
  redirectChain: BrokenTargetRedirectHop[];
  headers: BrokenTargetDiagnosticHeaders;
  error?: string | null;
};

export type BrokenTargetItem = {
  url: string;
  sourceUrl: string;
  sourceDomain: string | null;
  statusCode: number | null;
};

export type AuthoritySnapshot = {
  weekStart: string;
  referringDomains: number;
  referringMainDomains?: number | null;
  dofollowReferringDomains: number | null;
  newReferringDomains: number;
  lostReferringDomains: number;
  backlinks: number;
  brokenBacklinks: number;
  brokenTargetsVerifiedAt?: string | null;
  domainRating?: number | null;
  ahrefsRank?: number | null;
  rank?: number | null;
  spamScore: number;
  topTargets: Array<{ url: string; referringDomains: number }>;
  brokenTargets: BrokenTargetItem[];
  resolvedBrokenTargets?: BrokenTargetItem[];
  brokenTargetDiagnostics?: Record<string, BrokenTargetProbeDiagnostic>;
  topReferringDomains: Array<{ domain: string; backlinks: number | null; rank: number | null }>;
  fetchedAt: string;
};

export type AuthorityRecheckSummary = {
  snapshotFound: boolean;
  checkedCount: number;
  resolvedCount: number;
  activeCount: number;
  verifiedAt: string;
  targetUrl: string | null;
  targetOutcome: 'resolved' | 'broken' | null;
  statusCode: number | null;
};

export type AuthoritySnapshotsPayload = {
  snapshots: AuthoritySnapshot[];
  capability: { status: 'ready' | 'blocked'; reason?: string };
  recheck?: AuthorityRecheckSummary;
};

export type AuthorityPlacement = {
  id: number | null;
  placementKey: string;
  kind: 'registry' | 'article' | 'directory';
  sourceDomain: string;
  title: string;
  listingUrl: string | null;
  targetUrls: string[];
  status: 'submitted' | 'live' | 'lost' | 'rejected';
  linkRel: 'dofollow' | 'nofollow' | 'unknown';
  directoryId: number | null;
  utmCampaignId: number | null;
  notes: string | null;
  submittedAt: string;
  verifiedAt: string | null;
  referralSessions28d: number;
};

export type AuthorityUnclaimedChannel = {
  kind: 'registry' | 'article' | 'directory';
  sourceDomain: string;
  name: string;
  submissionUrl: string | null;
  category: string | null;
  expectedLinkRel: 'dofollow' | 'nofollow' | 'unknown';
  claimedBySiteCount: number;
  liveOnSiteCount: number;
};

export type AuthorityPlacementsPayload = {
  siteDomain: string;
  placements: AuthorityPlacement[];
  unclaimedChannels: AuthorityUnclaimedChannel[];
  summary: {
    total: number;
    live: number;
    dofollowLive: number;
    submitted: number;
    lost: number;
    rejected: number;
    unclaimed: number;
    referralSessions28d: number;
  };
  verification?: {
    verifiedCount: number;
    liveCount: number;
    lostCount: number;
  };
};

export const siteAuthorityQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'authority'] as const,
    queryFn: ({ signal }) =>
      apiFetch<AuthoritySnapshotsPayload>(`/api/sites/${siteId}/authority/snapshots`, { signal }),
    staleTime: 5 * 60_000,
  });

export const siteAuthorityPlacementsQueryOptions = (workspaceId: string, siteId: number) =>
  queryOptions({
    queryKey: ['workspace', workspaceId, 'site', siteId, 'authority-placements'] as const,
    queryFn: ({ signal }) =>
      apiFetch<AuthorityPlacementsPayload>(`/api/sites/${siteId}/authority/placements`, { signal }),
    staleTime: 60_000,
  });
