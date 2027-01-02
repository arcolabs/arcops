import { createFileRoute } from '@tanstack/react-router';
import { allMethods } from '@/server/next-shim';

import { withAuth } from '@/lib/withAuth';
import { credentialWritesFrozen } from '@/lib/credential-write-fence';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import {
  assertV2Enabled,
  emailProviderSchema,
  EmailIntegrationError,
  normalizeEmailReturnTo,
  providerOAuthEnabled,
} from '@/lib/email-integrations/contracts';
import {
  buildEmailOAuthCookie,
  consumeEmailOAuthSession,
  emailOAuthRedirectUri,
  readEmailOAuthCookie,
} from '@/lib/email-integrations/oauth-state';
import {
  exchangeEmailOAuthCode,
  revokeEmailOAuthToken,
} from '@/lib/email-integrations/oauth-provider';
import {
  recordEmailOAuthCleanup,
  saveOAuthEmailConnection,
} from '@/lib/email-integrations/connections';

async function persistCleanupWithRetry(
  input: Parameters<typeof recordEmailOAuthCleanup>[0],
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await recordEmailOAuthCleanup(input);
      return true;
    } catch {
      // Give a transient database failure a few immediate chances before
      // surfacing the explicit manual-recovery path to the human.
    }
  }
  return false;
}

function redirectWithResult(
  res: any,
  returnTo: string,
  key: 'email_connected' | 'email_error',
  value: string,
) {
  const safeReturnTo = normalizeEmailReturnTo(returnTo);
  const url = new URL(safeReturnTo, 'https://arcops.local');
  url.searchParams.set(key, value.slice(0, 240));
  return res.redirect(`${url.pathname}${url.search}${url.hash}`);
}

const routeHandler = withAuth(async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (credentialWritesFrozen()) {
    return redirectWithResult(
      res,
      '/settings/integrations',
      'email_error',
      'Credential writes are temporarily frozen.',
    );
  }
  const actor = await requireCurrentOrgAdminActor(req);
  if (!actor) return workspaceAdminRequired(res);
  const parsedProvider = emailProviderSchema.safeParse(req.query.provider);
  if (!parsedProvider.success) return res.status(404).json({ error: 'Unknown email provider' });
  const provider = parsedProvider.data;
  let returnTo = '/settings/integrations';
  try {
    assertV2Enabled();
    const redirectUri = emailOAuthRedirectUri(req, provider);
    const session = await consumeEmailOAuthSession({
      provider,
      rawState: req.query.state,
      cookieState: readEmailOAuthCookie(provider, req.headers.cookie),
      orgId: actor.orgId,
      userId: actor.baUserId,
      redirectUri,
    });
    returnTo = session.returnTo;
    res.setHeader('Set-Cookie', buildEmailOAuthCookie(provider, null, req));
    if (!providerOAuthEnabled(provider)) {
      throw new EmailIntegrationError(
        'provider_oauth_disabled',
        `${provider} OAuth connections are not enabled.`,
        503,
      );
    }
    if (typeof req.query.error === 'string' && req.query.error) {
      return redirectWithResult(
        res,
        returnTo,
        'email_error',
        `Provider rejected access: ${req.query.error.slice(0, 160)}`,
      );
    }
    if (typeof req.query.code !== 'string' || !req.query.code) {
      throw new EmailIntegrationError(
        'oauth_code_missing',
        'OAuth authorization code is missing.',
        400,
      );
    }
    const bundle = await exchangeEmailOAuthCode({
      provider,
      code: req.query.code,
      redirectUri,
      codeVerifier: session.codeVerifier,
    });
    try {
      await saveOAuthEmailConnection({
        orgId: actor.orgId,
        userId: actor.baUserId,
        provider,
        bundle,
        expectedAuthorizationVersion: session.authorizationVersion,
        targetConnectionUid: session.targetConnectionUid,
        auditActorEmail: req.user?.email || actor.baUserId,
      });
    } catch (saveError) {
      const token = bundle.refreshToken || bundle.accessToken;
      const tokenType = bundle.refreshToken ? 'refresh_token' : 'access_token';
      try {
        await revokeEmailOAuthToken(provider, token, tokenType);
      } catch {
        const recorded = await persistCleanupWithRetry({
          orgId: actor.orgId,
          provider,
          token,
          tokenType,
          auditActorEmail: req.user?.email || actor.baUserId,
        });
        if (!recorded) {
          throw new EmailIntegrationError(
            'oauth_cleanup_unavailable',
            'Email OAuth grant cleanup could not be persisted. Revoke the app in the provider console before retrying.',
            503,
          );
        }
      }
      throw saveError;
    }
    return redirectWithResult(res, returnTo, 'email_connected', provider);
  } catch (error) {
    const code =
      error instanceof EmailIntegrationError ? error.code : 'email_oauth_callback_failed';
    const message =
      error instanceof EmailIntegrationError ? error.message : 'Email provider connection failed.';
    console.error(`[email-oauth] callback failed provider=${provider} code=${code}`);
    return redirectWithResult(res, returnTo, 'email_error', `${code}: ${message}`);
  }
});

export const Route = createFileRoute('/api/email/oauth/$provider/callback')({
  server: { handlers: allMethods(routeHandler) },
});
