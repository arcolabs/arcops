import type { ResolvedShareLink } from '@/lib/share-links-shared';
import {
  presentPublicSharedReport,
  type PublicSharedReportBootstrapPayload,
} from './public-shared-report';

type PublicShareLinkResolver = (token: string) => Promise<ResolvedShareLink | null>;
type PublicShareLinkViewRecorder = (token: string) => Promise<void>;

export async function loadPublicSharedReportFromServer(
  token: string,
  resolve?: PublicShareLinkResolver,
  recordView?: PublicShareLinkViewRecorder,
): Promise<PublicSharedReportBootstrapPayload | null> {
  const normalizedToken = token.trim();
  if (!normalizedToken) return null;

  try {
    const tenantModule = resolve ? null : await import('@/lib/db/tenant');
    const resolver = resolve ?? tenantModule!.resolvePublicShareLink;
    const payload = presentPublicSharedReport(await resolver(normalizedToken));
    if (payload) {
      const tracker = recordView ?? (resolve ? undefined : tenantModule?.recordPublicShareLinkView);
      if (tracker) {
        await tracker(normalizedToken).catch(() => {});
      }
    }
    return payload;
  } catch {
    return null;
  }
}
