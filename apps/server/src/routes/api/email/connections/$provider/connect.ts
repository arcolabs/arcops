import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  emailProviderSchema,
  providerOAuthEnabled,
  EmailIntegrationError,
  normalizeEmailReturnTo,
} from '@/lib/email-integrations/contracts';
import { createEmailOAuthSession } from '@/lib/email-integrations/oauth-state';
import { buildEmailOAuthAuthorizeUrl } from '@/lib/email-integrations/oauth-provider';
import { emailIntegrationErrorResponse } from '@/lib/email-integrations/http';

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  try {
    assertV2Enabled();
    const parsedProvider = emailProviderSchema.safeParse(req.query.provider);
    if (!parsedProvider.success) {
      throw new EmailIntegrationError('email_provider_invalid', 'Email provider is invalid.', 404);
    }
    const provider = parsedProvider.data;
    if (!providerOAuthEnabled(provider)) {
      throw new EmailIntegrationError(
        'provider_oauth_disabled',
        `${provider} OAuth connections are not enabled.`,
        503,
      );
    }
    const returnTo = normalizeEmailReturnTo(req.body?.return_to);
    const rawConnectionUid = req.body?.connection_uid;
    let connectionUid: string | undefined;
    if (rawConnectionUid !== undefined && rawConnectionUid !== null && rawConnectionUid !== '') {
      if (
        typeof rawConnectionUid !== 'string' ||
        rawConnectionUid.trim().length < 5 ||
        rawConnectionUid.trim().length > 100
      ) {
        throw new EmailIntegrationError(
          'connection_uid_invalid',
          'connection_uid is invalid.',
          422,
        );
      }
      connectionUid = rawConnectionUid.trim();
    }
    const session = await createEmailOAuthSession({
      provider,
      orgId: actor.orgId,
      userId: actor.baUserId,
      returnTo,
      connectionUid,
      req,
    });
    const url = buildEmailOAuthAuthorizeUrl({
      provider,
      state: session.state,
      redirectUri: session.redirectUri,
      codeChallenge: session.codeChallenge,
    });
    res.setHeader('Set-Cookie', session.cookie);
    return res.status(200).json({ url });
  } catch (error) {
    return emailIntegrationErrorResponse(res, error);
  }
});

export const Route = createFileRoute('/api/email/connections/$provider/connect')({
  server: { handlers: allMethods(routeHandler) },
});
