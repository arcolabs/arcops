import { createFileRoute } from '@tanstack/react-router';
import Stripe from 'stripe';
import { allMethods } from '@/server/next-shim';

import { db } from '@/lib/db';
import { sites } from '@/db/schema';
import { and, eq, sql } from 'drizzle-orm';
import { withAuthOrToken } from '@/lib/withAuthOrToken';
import { currentCiphertextKeyId, encrypt, decrypt } from '@/lib/crypto';
import { logAudit } from '@/lib/audit';
import { jsonError } from '@/lib/api-error';
import { requireCurrentOrgAdminActor, workspaceAdminRequired } from '@/lib/org-admin';
import { normalizeAppAliases } from '@/lib/stripe-app-isolation';
import { z } from 'zod';

const STRIPE_AUTO_WEBHOOK_EVENTS: Stripe.WebhookEndpointCreateParams.EnabledEvent[] = [
  'customer.created',
  'customer.updated',
  'customer.deleted',
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'invoice.paid',
  'invoice.payment_succeeded',
  'invoice.payment_failed',
  'invoice.finalized',
  'invoice.voided',
  'charge.succeeded',
  'charge.updated',
  'charge.captured',
  'charge.refunded',
  'refund.created',
  'refund.updated',
  'charge.dispute.funds_withdrawn',
  'charge.dispute.closed',
  'payment_intent.succeeded',
];

type ProvisionedStripeWebhook = {
  secret: string;
  createdEndpointId: string;
  staleEndpointIds: string[];
  stripe: Stripe;
};

async function provisionStripeWebhookEndpoint(
  siteId: number,
  cleanDomain: string,
  stripeSecretKey: string,
): Promise<ProvisionedStripeWebhook> {
  const trimmedKey = stripeSecretKey.trim();
  const configuredBase = process.env.BETTER_AUTH_URL?.trim().replace(/\/+$/, '') ?? '';
  if (!configuredBase.startsWith('https://')) {
    throw new Error('Automatic Stripe webhook registration requires a public HTTPS base URL.');
  }
  const webhookUrl = `${configuredBase}/api/stripe/webhook/${siteId}`;
  const stripe = new Stripe(trimmedKey, { timeout: 12_000 });
  const existing = await stripe.webhookEndpoints.list({ limit: 100 });
  const staleEndpointIds = existing.data.filter((ep) => ep.url === webhookUrl).map((ep) => ep.id);
  const created = await stripe.webhookEndpoints.create({
    url: webhookUrl,
    enabled_events: STRIPE_AUTO_WEBHOOK_EVENTS,
    description: `Arcops Revenue Sync (${cleanDomain})`,
  });
  if (typeof created.secret !== 'string' || !created.secret.startsWith('whsec_')) {
    await stripe.webhookEndpoints.del(created.id).catch(() => {});
    throw new Error('Stripe did not return a webhook signing secret.');
  }
  return {
    secret: created.secret,
    createdEndpointId: created.id,
    staleEndpointIds,
    stripe,
  };
}

// Credential-writing boundary: every accepted field is declared and bounded
// here. Previously this handler destructured req.body raw — a non-string
// domain crashed on .replace (500) and an arbitrarily-shaped allowed_origins
// was written straight to the DB.
const updateSiteBodySchema = z
  .object({
    domain: z.string().trim().min(1).max(253).optional(),
    name: z.string().trim().max(200).optional(),
    stripe_secret_key: z.string().max(500).nullable().optional(),
    stripe_webhook_secret: z.string().max(500).nullable().optional(),
    lark_webhook_url: z.string().max(2_048).nullable().optional(),
    cf_email_account_id: z.string().max(200).nullable().optional(),
    cf_email_token: z.string().max(500).nullable().optional(),
    allowed_origins: z.string().max(4_000).nullable().optional(),
    stripe_app_aliases: z.array(z.string().trim().min(1).max(64)).max(20).nullable().optional(),
    archived: z.boolean().optional(),
  })
  .strict();

function maskKey(value) {
  if (!value) return value;
  return '••••' + value.slice(-4);
}

function presentSite(site) {
  // Explicit snake_case projection. Spreading the drizzle row would leak
  // the raw ciphertext under its camelCase keys (stripeSecretKey,
  // stripeWebhookSecret) alongside the masked snake_case fields.
  return {
    id: site.id,
    name: site.name,
    domain: site.domain,
    allowed_origins: site.allowedOrigins,
    archived_at: site.archivedAt,
    created_at: site.createdAt,
    stripe_secret_key: maskKey(decrypt(site.stripeSecretKey, site.stripeSecretKeyCiphertextKeyId)),
    stripe_webhook_secret: maskKey(
      decrypt(site.stripeWebhookSecret, site.stripeWebhookSecretCiphertextKeyId),
    ),
    lark_webhook_url: maskKey(decrypt(site.larkWebhookUrl, site.larkWebhookUrlCiphertextKeyId)),
    cf_email_account_id: site.cfEmailAccountId, // identifier, not a secret — shown plain
    cf_email_token: maskKey(decrypt(site.cfEmailTokenEncrypted, site.cfEmailTokenCiphertextKeyId)),
    stripe_backfill_status: site.stripeBackfillStatus,
    stripe_backfill_progress: site.stripeBackfillProgress,
    stripe_last_reconciled_at: site.stripeLastReconciledAt,
    stripe_app_aliases: site.stripeAppAliasesJson ?? [],
  };
}

export const routeHandler = withAuthOrToken(
  async function handler(req, res) {
    const { id } = req.query;
    const siteId = Number(id);
    if (!Number.isInteger(siteId) || siteId <= 0) {
      return jsonError(res, {
        code: 'invalid_site_id',
        message: 'Site id must be a positive integer.',
        httpStatus: 422,
      });
    }

    const orgId = req.org?.orgId;
    if (!orgId) {
      return jsonError(res, {
        code: 'tenant_unbound',
        message: 'Workspace is not resolved.',
        httpStatus: 401,
      });
    }
    const siteScope = and(eq(sites.id, siteId), eq(sites.orgId, orgId));

    const [site] = await db.select().from(sites).where(siteScope);
    if (!site) {
      return res.status(404).json({ error: 'Site not found' });
    }

    // Credential, configuration, archive, and deletion operations require an
    // attributable human owner/admin in the site's current workspace. A scoped
    // BA API key is deliberately insufficient even when it has write scope.
    if (req.method !== 'GET' && !(await requireCurrentOrgAdminActor(req))) {
      return workspaceAdminRequired(res);
    }

    if (req.method === 'GET') {
      return res.status(200).json({ site: presentSite(site) });
    }

    if (req.method === 'PUT' || req.method === 'PATCH') {
      const parsedBody = updateSiteBodySchema.safeParse(req.body ?? {});
      if (!parsedBody.success) {
        return jsonError(res, {
          code: 'invalid_site_update',
          message: 'Invalid site update payload.',
          httpStatus: 422,
          detail: {
            issues: parsedBody.error.issues.map((issue) => ({
              path: issue.path.join('.'),
              code: issue.code,
            })),
          },
        });
      }
      const {
        domain,
        name,
        stripe_secret_key,
        stripe_webhook_secret,
        lark_webhook_url,
        cf_email_account_id,
        cf_email_token,
        allowed_origins,
        stripe_app_aliases,
        archived,
      } = parsedBody.data;

      const cleanDomain = domain
        ? domain.replace(/^https?:\/\//, '').replace(/\/+$/, '')
        : site.domain;

      if (archived !== undefined) {
        const nextArchivedAt = archived ? new Date() : null;
        await db.update(sites).set({ archivedAt: nextArchivedAt }).where(siteScope);
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: archived ? 'site.archived' : 'site.unarchived',
          targetType: 'site',
          targetId: siteId,
          metadata: { domain: site.domain, name: site.name },
        });
      }

      if (domain !== undefined || name !== undefined) {
        try {
          await db
            .update(sites)
            .set({ domain: cleanDomain, name: name || site.name })
            .where(siteScope);
        } catch (err: any) {
          if (err?.message?.includes('unique') || err?.message?.includes('duplicate')) {
            return res.status(409).json({ error: 'Another site already uses this domain.' });
          }
          throw err;
        }
      }

      let provisionedWebhook: ProvisionedStripeWebhook | null = null;
      let resolvedWebhookSecret = stripe_webhook_secret;
      if (stripe_secret_key) {
        const trimmedKey = stripe_secret_key.trim();
        if (!/^[rs]k_(live|test)_[A-Za-z0-9]{16,}$/.test(trimmedKey)) {
          return jsonError(res, {
            code: 'invalid_stripe_key',
            message: 'Stripe key must start with rk_live_, sk_live_, rk_test_, or sk_test_.',
            httpStatus: 422,
          });
        }
        if (!resolvedWebhookSecret?.trim()) {
          try {
            provisionedWebhook = await provisionStripeWebhookEndpoint(
              siteId,
              cleanDomain,
              trimmedKey,
            );
            resolvedWebhookSecret = provisionedWebhook.secret;
          } catch {
            return jsonError(res, {
              code: 'stripe_webhook_provision_failed',
              message:
                'Could not register Stripe webhook automatically. Ensure the Restricted Key is valid and includes Webhook Endpoints (Write) permission.',
              httpStatus: 422,
            });
          }
        }
      }

      if (stripe_secret_key !== undefined || resolvedWebhookSecret !== undefined) {
        const stripeUpdates: Record<string, unknown> = {};
        const versionConditions = [eq(sites.id, siteId), eq(sites.orgId, orgId)];

        if (stripe_secret_key !== undefined) {
          const newKeyCipher = stripe_secret_key ? encrypt(stripe_secret_key.trim()) : null;
          stripeUpdates.stripeSecretKey = newKeyCipher;
          stripeUpdates.stripeSecretKeyCiphertextKeyId = newKeyCipher
            ? currentCiphertextKeyId()
            : null;
          stripeUpdates.stripeSecretKeyCredentialVersion = sql`${sites.stripeSecretKeyCredentialVersion} + 1`;
          versionConditions.push(
            eq(sites.stripeSecretKeyCredentialVersion, site.stripeSecretKeyCredentialVersion),
          );
          if (
            stripe_secret_key &&
            (!site.stripeBackfillStatus || site.stripeBackfillStatus === 'failed')
          ) {
            stripeUpdates.stripeBackfillStatus = 'pending';
            stripeUpdates.stripeBackfillProgress = 0;
            stripeUpdates.stripeBackfillCursor = null;
          }
        }

        if (resolvedWebhookSecret !== undefined) {
          const newWebhookCipher = resolvedWebhookSecret
            ? encrypt(resolvedWebhookSecret.trim())
            : null;
          stripeUpdates.stripeWebhookSecret = newWebhookCipher;
          stripeUpdates.stripeWebhookSecretCiphertextKeyId = newWebhookCipher
            ? currentCiphertextKeyId()
            : null;
          stripeUpdates.stripeWebhookSecretCredentialVersion = sql`${sites.stripeWebhookSecretCredentialVersion} + 1`;
          versionConditions.push(
            eq(
              sites.stripeWebhookSecretCredentialVersion,
              site.stripeWebhookSecretCredentialVersion,
            ),
          );
        }

        const [saved] = await db
          .update(sites)
          .set(stripeUpdates)
          .where(and(...versionConditions))
          .returning({ id: sites.id });

        if (!saved) {
          if (provisionedWebhook) {
            await provisionedWebhook.stripe.webhookEndpoints
              .del(provisionedWebhook.createdEndpointId)
              .catch(() => {});
          }
          return res
            .status(409)
            .json({ error: 'Site credentials changed; retry with a fresh read.' });
        }

        if (provisionedWebhook) {
          for (const staleId of provisionedWebhook.staleEndpointIds) {
            if (staleId !== provisionedWebhook.createdEndpointId) {
              await provisionedWebhook.stripe.webhookEndpoints.del(staleId).catch(() => {});
            }
          }
        }

        if (stripe_secret_key !== undefined) {
          void logAudit({
            user: req.user,
            req,
            siteId,
            action: stripe_secret_key ? 'site.stripe_key_set' : 'site.stripe_key_cleared',
            targetType: 'site',
            targetId: siteId,
            metadata: { domain: cleanDomain },
          });
        }
        if (resolvedWebhookSecret !== undefined) {
          void logAudit({
            user: req.user,
            req,
            siteId,
            action: resolvedWebhookSecret
              ? 'site.stripe_webhook_secret_set'
              : 'site.stripe_webhook_secret_cleared',
            targetType: 'site',
            targetId: siteId,
            metadata: { domain: cleanDomain },
          });
        }
      }

      if (lark_webhook_url !== undefined) {
        const newCipher = lark_webhook_url ? encrypt(lark_webhook_url) : null;
        const [saved] = await db
          .update(sites)
          .set({
            larkWebhookUrl: newCipher,
            larkWebhookUrlCiphertextKeyId: newCipher ? currentCiphertextKeyId() : null,
            larkWebhookUrlCredentialVersion: sql`${sites.larkWebhookUrlCredentialVersion} + 1`,
          })
          .where(
            and(
              eq(sites.id, siteId),
              eq(sites.orgId, orgId),
              eq(sites.larkWebhookUrlCredentialVersion, site.larkWebhookUrlCredentialVersion),
            ),
          )
          .returning({ id: sites.id });
        if (!saved)
          return res
            .status(409)
            .json({ error: 'Site credentials changed; retry with a fresh read.' });
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: lark_webhook_url ? 'site.lark_webhook_set' : 'site.lark_webhook_cleared',
          targetType: 'site',
          targetId: siteId,
          metadata: { domain: cleanDomain },
        });
      }

      if (cf_email_account_id !== undefined) {
        const next = cf_email_account_id || null;
        await db.update(sites).set({ cfEmailAccountId: next }).where(siteScope);
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: next ? 'site.cf_email_account_set' : 'site.cf_email_account_cleared',
          targetType: 'site',
          targetId: siteId,
          metadata: { domain: cleanDomain },
        });
      }

      if (cf_email_token !== undefined) {
        const newCipher = cf_email_token ? encrypt(cf_email_token) : null;
        const [saved] = await db
          .update(sites)
          .set({
            cfEmailTokenEncrypted: newCipher,
            cfEmailTokenCiphertextKeyId: newCipher ? currentCiphertextKeyId() : null,
            cfEmailTokenCredentialVersion: sql`${sites.cfEmailTokenCredentialVersion} + 1`,
          })
          .where(
            and(
              eq(sites.id, siteId),
              eq(sites.orgId, orgId),
              eq(sites.cfEmailTokenCredentialVersion, site.cfEmailTokenCredentialVersion),
            ),
          )
          .returning({ id: sites.id });
        if (!saved)
          return res
            .status(409)
            .json({ error: 'Site credentials changed; retry with a fresh read.' });
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: cf_email_token ? 'site.cf_email_token_set' : 'site.cf_email_token_cleared',
          targetType: 'site',
          targetId: siteId,
          metadata: { domain: cleanDomain },
        });
      }

      if (allowed_origins !== undefined) {
        const next = allowed_origins || null;
        await db.update(sites).set({ allowedOrigins: next }).where(siteScope);
        if ((site.allowedOrigins || null) !== next) {
          void logAudit({
            user: req.user,
            req,
            siteId,
            action: 'site.allowed_origins_updated',
            targetType: 'site',
            targetId: siteId,
            metadata: { previous: site.allowedOrigins, next },
          });
        }
      }

      if (stripe_app_aliases !== undefined) {
        const normalized = normalizeAppAliases(stripe_app_aliases);
        const nextAliases = normalized.length > 0 ? normalized : null;
        await db.update(sites).set({ stripeAppAliasesJson: nextAliases }).where(siteScope);
        void logAudit({
          user: req.user,
          req,
          siteId,
          action: 'site.stripe_app_aliases_updated',
          targetType: 'site',
          targetId: siteId,
          metadata: { previous: site.stripeAppAliasesJson ?? [], next: nextAliases ?? [] },
        });
      }

      const [updated] = await db.select().from(sites).where(siteScope);
      if (!updated) {
        return res.status(404).json({ error: 'Site not found' });
      }
      return res.status(200).json({ site: presentSite(updated) });
    }

    if (req.method === 'DELETE') {
      await db.delete(sites).where(siteScope);
      void logAudit({
        user: req.user,
        req,
        siteId,
        action: 'site.deleted',
        targetType: 'site',
        targetId: siteId,
        metadata: { domain: site.domain, name: site.name },
      });
      return res.status(200).json({ success: true });
    }

    res.status(405).json({ error: 'Method not allowed' });
  },
  { requiredScope: { GET: 'read', PUT: 'write', PATCH: 'write', DELETE: 'write' } },
);

export const Route = createFileRoute('/api/sites/$id')({
  server: { handlers: allMethods(routeHandler) },
});
