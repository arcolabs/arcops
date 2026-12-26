import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';

import { systemDb } from '@/lib/db/tenant';
import { AUTH_FRESH_SESSION_SECONDS } from '@/lib/auth-policy';
import type { BaSessionUser } from '@/lib/ba-session';

type WorkspaceDeletionMembershipRow = {
  organization_id: string;
  organization_name: string;
  organization_slug: string;
  role: string;
  owner_count: number | string;
  member_count: number | string;
  site_count: number | string;
  active_paid_subscription_count: number | string;
  billing_email_match_count: number | string;
};

type PersonalAccountRow = {
  id: string;
  email: string;
  active_session_count: number | string;
  provider_count: number | string;
  providers: string[] | null;
};

export type AccountDeletionWorkspace = {
  id: string;
  name: string;
  slug: string;
  role: string;
  ownerCount: number;
  memberCount: number;
  siteCount: number;
  requiresOwnershipTransfer: boolean;
  /** Workspaces with a live paid Growth subscription that keeps billing
   *  after this account is gone (the subscription belongs to the org). */
  activePaidSubscriptionCount: number;
  /** True when the workspace's Stripe billing contact is this account's
   *  email — anonymized during deletion. */
  usesYourBillingEmail: boolean;
};

export type AccountDeletionPreview = {
  ownershipGatePassed: boolean;
  blocker: null | {
    code: 'ownership_transfer_required';
    workspaceCount: number;
  };
  memberships: AccountDeletionWorkspace[];
  personalIdentity: {
    activeSessionCount: number;
    providerAccountCount: number;
    signInMethods: Array<'email_code' | 'google'>;
    connectedProviderIds: string[];
  };
  preservedWorkspaceData: {
    sites: true;
    analytics: true;
    inbox: true;
    billingFacts: true;
    integrations: true;
    apiKeys: true;
    auditHistory: true;
  };
};

export type AccountDeletionReceipt = {
  requestId: string;
  state: 'completed';
  completedAt: string;
  preservedWorkspaceCount: number;
};

type AccountDeletionReceiptRow = {
  id: string;
  state: 'processing' | 'completed';
  workspace_ids: unknown;
  completed_at: Date | string | null;
};

type LockedIdentityRow = {
  id: string;
  email: string;
  session_id: string;
  session_created_at: Date | string;
  expires_at: Date | string;
};

type LockedMembershipRow = {
  organization_id: string;
  role: string;
};

type LockedOwnershipRow = LockedMembershipRow & { owner_count: number | string };

export class AccountDeletionError extends Error {
  constructor(
    public readonly httpStatus: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AccountDeletionError';
  }
}

const IDEMPOTENCY_KEY_MIN_LENGTH = 32;
const IDEMPOTENCY_KEY_MAX_LENGTH = 200;

function hashIdempotencyKey(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

export function accountDeletionEnabled(): boolean {
  return process.env.ACCOUNT_DELETION_ENABLED === '1';
}

export function accountDeletionIdempotencyHash(raw: unknown): string {
  if (
    typeof raw !== 'string' ||
    raw.length < IDEMPOTENCY_KEY_MIN_LENGTH ||
    raw.length > IDEMPOTENCY_KEY_MAX_LENGTH ||
    !/^[\x21-\x7E]+$/.test(raw)
  ) {
    throw new AccountDeletionError(
      400,
      'invalid_idempotency_key',
      `Idempotency-Key must be ${IDEMPOTENCY_KEY_MIN_LENGTH}-${IDEMPOTENCY_KEY_MAX_LENGTH} visible ASCII characters.`,
    );
  }
  return hashIdempotencyKey(raw);
}

function workspaceIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function receiptFromRow(row: AccountDeletionReceiptRow): AccountDeletionReceipt | null {
  if (row.state !== 'completed' || !row.completed_at) return null;
  return {
    requestId: row.id,
    state: 'completed',
    completedAt: new Date(row.completed_at).toISOString(),
    preservedWorkspaceCount: workspaceIds(row.workspace_ids).length,
  };
}

export async function findCompletedAccountDeletion(
  idempotencyKeyHash: string,
): Promise<AccountDeletionReceipt | null> {
  const rows = (await systemDb.execute(sql`
    SELECT id, state, workspace_ids, completed_at
    FROM account_deletion_requests
    WHERE idempotency_key_hash = ${idempotencyKeyHash}
    LIMIT 1
  `)) as unknown as AccountDeletionReceiptRow[];
  return rows[0] ? receiptFromRow(rows[0]) : null;
}

function isFreshSession(createdAt: Date | string): boolean {
  const age = Date.now() - new Date(createdAt).getTime();
  return Number.isFinite(age) && age >= 0 && age <= AUTH_FRESH_SESSION_SECONDS * 1_000;
}

export async function deletePersonalAccount(input: {
  user: BaSessionUser;
  idempotencyKeyHash: string;
}): Promise<AccountDeletionReceipt> {
  if (!accountDeletionEnabled()) {
    throw new AccountDeletionError(
      503,
      'account_deletion_disabled',
      'Account deletion is not enabled in this environment.',
    );
  }

  try {
    return await systemDb.transaction(
      async (tx) => {
        const existingRows = (await tx.execute(sql`
        SELECT id, state, workspace_ids, completed_at
        FROM account_deletion_requests
        WHERE idempotency_key_hash = ${input.idempotencyKeyHash}
        FOR UPDATE
      `)) as unknown as AccountDeletionReceiptRow[];
        if (existingRows[0]) {
          const receipt = receiptFromRow(existingRows[0]);
          if (receipt) return receipt;
          throw new AccountDeletionError(
            409,
            'account_deletion_in_progress',
            'Account deletion is already in progress.',
          );
        }

        const identityRows = (await tx.execute(sql`
        SELECT
          u.id,
          u.email,
          s.id AS session_id,
          s.created_at AS session_created_at,
          s.expires_at
        FROM "user" u
        INNER JOIN session s ON s.user_id = u.id
        WHERE u.id = ${input.user.baUserId}
          AND s.id = ${input.user.sessionId}
        FOR UPDATE OF u, s
      `)) as unknown as LockedIdentityRow[];
        const identity = identityRows[0];
        if (!identity || new Date(identity.expires_at).getTime() <= Date.now()) {
          throw new AccountDeletionError(
            401,
            'session_invalid',
            'The current session is no longer valid.',
          );
        }
        if (
          identity.session_id !== input.user.sessionId ||
          !isFreshSession(identity.session_created_at) ||
          !isFreshSession(input.user.sessionCreatedAt)
        ) {
          throw new AccountDeletionError(
            403,
            'fresh_session_required',
            'Sign in again before deleting your account.',
          );
        }

        const membershipRows = (await tx.execute(sql`
        SELECT
          organization_id,
          role
        FROM member current_member
        WHERE user_id = ${input.user.baUserId}
        ORDER BY organization_id
        FOR UPDATE
      `)) as unknown as LockedMembershipRow[];
        const organizationIds = membershipRows.map((row) => row.organization_id);

        if (organizationIds.length > 0) {
          await tx.execute(sql`
          SELECT id
          FROM organization
          WHERE id IN (${sql.join(
            organizationIds.map((id) => sql`${id}`),
            sql`, `,
          )})
          ORDER BY id
          FOR UPDATE
        `);
          await tx.execute(sql`
          SELECT id
          FROM member
          WHERE organization_id IN (${sql.join(
            organizationIds.map((id) => sql`${id}`),
            sql`, `,
          )})
          ORDER BY organization_id, id
          FOR UPDATE
        `);
        }

        const ownershipRows =
          organizationIds.length === 0
            ? []
            : ((await tx.execute(sql`
          SELECT
            current_member.organization_id,
            current_member.role,
            count(*) FILTER (WHERE all_members.role = 'owner') AS owner_count
          FROM member current_member
          INNER JOIN member all_members
            ON all_members.organization_id = current_member.organization_id
          WHERE current_member.user_id = ${input.user.baUserId}
          GROUP BY current_member.organization_id, current_member.role
          ORDER BY current_member.organization_id
        `)) as unknown as LockedOwnershipRow[]);
        const soleOwnerCount = ownershipRows.filter(
          (row) => row.role === 'owner' && toCount(row.owner_count) <= 1,
        ).length;
        if (soleOwnerCount > 0) {
          throw new AccountDeletionError(
            409,
            'ownership_transfer_required',
            'Transfer workspace ownership before deleting your account.',
          );
        }

        const requestId = randomUUID();
        const deletedEmail = `deleted+${requestId}@users.invalid`;
        await tx.execute(sql`
        INSERT INTO account_deletion_requests (
          id,
          idempotency_key_hash,
          better_auth_user_id,
          workspace_ids,
          state
        ) VALUES (
          ${requestId},
          ${input.idempotencyKeyHash},
          ${input.user.baUserId},
          ${JSON.stringify(organizationIds)}::jsonb,
          'processing'
        )
      `);

        const legacyRows = (await tx.execute(sql`
        SELECT legacy_user_id
        FROM legacy_user_map
        WHERE better_auth_user_id = ${input.user.baUserId}
        FOR UPDATE
      `)) as unknown as Array<{ legacy_user_id: number }>;
        const legacyUserId = legacyRows[0]?.legacy_user_id ?? null;

        await tx.execute(sql`
        DELETE FROM invitation
        WHERE status = 'pending' AND lower(email) = lower(${identity.email})
      `);
        await tx.execute(sql`
        UPDATE invitation
        SET email = ${deletedEmail}
        WHERE status <> 'pending' AND lower(email) = lower(${identity.email})
      `);
        // Platform billing belongs to the org, not the person: an active
        // subscription keeps billing the remaining owners by design (the
        // Stripe customer/subscription is retained org-side; cancellation
        // is an org-level action available to them). What must not survive
        // is this account's email as a billing contact — clear it in the
        // same transaction.
        await tx.execute(sql`
        UPDATE platform_billing_customers
        SET billing_email = NULL, updated_at = now()
        WHERE lower(billing_email) = lower(${identity.email})
      `);
        await tx.execute(sql`
        DELETE FROM verification
        WHERE lower(identifier) IN (
          lower(${identity.email}),
          'email-verification-otp-' || lower(${identity.email}),
          'sign-in-otp-' || lower(${identity.email}),
          'forget-password-otp-' || lower(${identity.email}),
          'change-email-otp-' || lower(${identity.email})
        )
      `);

        if (legacyUserId != null) {
          await tx.execute(sql`
          UPDATE api_tokens
          SET revoked_at = COALESCE(revoked_at, now())
          WHERE user_id = ${legacyUserId}
        `);
          await tx.execute(sql`
          DELETE FROM legacy_token_org WHERE token_user_id = ${legacyUserId}
        `);
          await tx.execute(sql`
          UPDATE audit_logs
          SET user_email = NULL, metadata = NULL
          WHERE user_id = ${legacyUserId}
             OR lower(user_email) = lower(${identity.email})
        `);
          await tx.execute(sql`
          UPDATE users
          SET
            email = ${deletedEmail},
            name = NULL,
            password_hash = NULL,
            updated_at = now()
          WHERE id = ${legacyUserId}
        `);
        } else {
          await tx.execute(sql`
          UPDATE audit_logs
          SET user_email = NULL, metadata = NULL
          WHERE lower(user_email) = lower(${identity.email})
        `);
        }

        await tx.execute(sql`
        DELETE FROM member WHERE user_id = ${input.user.baUserId}
      `);
        await tx.execute(sql`
        DELETE FROM session WHERE user_id = ${input.user.baUserId}
      `);
        await tx.execute(sql`
        DELETE FROM account WHERE user_id = ${input.user.baUserId}
      `);
        await tx.execute(sql`
        DELETE FROM legacy_user_map WHERE better_auth_user_id = ${input.user.baUserId}
      `);
        await tx.execute(sql`
        DELETE FROM "user" WHERE id = ${input.user.baUserId}
      `);

        const completedRows = (await tx.execute(sql`
        UPDATE account_deletion_requests
        SET state = 'completed', completed_at = now()
        WHERE id = ${requestId}
        RETURNING id, state, workspace_ids, completed_at
      `)) as unknown as AccountDeletionReceiptRow[];
        const receipt = completedRows[0] && receiptFromRow(completedRows[0]);
        if (!receipt) throw new Error('account deletion receipt was not completed');
        return receipt;
      },
      { isolationLevel: 'serializable', accessMode: 'read write' },
    );
  } catch (error: any) {
    if (error instanceof AccountDeletionError) throw error;
    if (error?.code === '23505') {
      const completed = await findCompletedAccountDeletion(input.idempotencyKeyHash);
      if (completed) return completed;
      throw new AccountDeletionError(
        409,
        'account_deletion_conflict',
        'Account deletion has already been requested.',
      );
    }
    if (error?.code === '40001' || error?.code === '40P01') {
      throw new AccountDeletionError(
        409,
        'account_deletion_conflict',
        'Workspace ownership changed during deletion. Review the account and try again.',
      );
    }
    if (error?.code === '23514' && String(error?.message).startsWith('workspace ')) {
      throw new AccountDeletionError(
        409,
        'ownership_transfer_required',
        'Workspace ownership changed during deletion. Review the account and try again.',
      );
    }
    throw error;
  }
}

function toCount(value: number | string): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

export async function buildAccountDeletionPreview(
  baUserId: string,
): Promise<AccountDeletionPreview | null> {
  const personalRows = (await systemDb.execute(sql`
    SELECT
      u.id,
      u.email,
      (
        SELECT count(*)
        FROM session s
        WHERE s.user_id = u.id AND s.expires_at > now()
      ) AS active_session_count,
      (
        SELECT count(*)
        FROM account a
        WHERE a.user_id = u.id
      ) AS provider_count,
      (
        SELECT array_agg(DISTINCT a.provider_id ORDER BY a.provider_id)
        FROM account a
        WHERE a.user_id = u.id
      ) AS providers
    FROM "user" u
    WHERE u.id = ${baUserId}
    LIMIT 1
  `)) as unknown as PersonalAccountRow[];
  const personal = personalRows[0];
  if (!personal) return null;

  const membershipRows = (await systemDb.execute(sql`
    SELECT
      org.id AS organization_id,
      org.name AS organization_name,
      org.slug AS organization_slug,
      current_member.role,
      (
        SELECT count(*)
        FROM member owners
        WHERE owners.organization_id = org.id AND owners.role = 'owner'
      ) AS owner_count,
      (
        SELECT count(*)
        FROM member all_members
        WHERE all_members.organization_id = org.id
      ) AS member_count,
      (
        SELECT count(*)
        FROM sites workspace_sites
        WHERE workspace_sites.org_id = org.id
      ) AS site_count,
      (
        SELECT count(*)
        FROM platform_product_entitlements ent
        WHERE ent.org_id = org.id
          AND ent.subscription_status IN ('active', 'trialing', 'past_due')
      ) AS active_paid_subscription_count,
      (
        SELECT count(*)
        FROM platform_billing_customers billing
        WHERE billing.org_id = org.id
          AND lower(billing.billing_email) = lower(${personal.email})
      ) AS billing_email_match_count
    FROM member current_member
    INNER JOIN organization org ON org.id = current_member.organization_id
    WHERE current_member.user_id = ${baUserId}
    ORDER BY org.created_at ASC, org.id ASC
  `)) as unknown as WorkspaceDeletionMembershipRow[];

  const memberships = membershipRows.map((row): AccountDeletionWorkspace => {
    const ownerCount = toCount(row.owner_count);
    return {
      id: row.organization_id,
      name: row.organization_name,
      slug: row.organization_slug,
      role: row.role,
      ownerCount,
      memberCount: toCount(row.member_count),
      siteCount: toCount(row.site_count),
      requiresOwnershipTransfer: row.role === 'owner' && ownerCount <= 1,
      activePaidSubscriptionCount: toCount(row.active_paid_subscription_count),
      usesYourBillingEmail: toCount(row.billing_email_match_count) > 0,
    };
  });
  const blocked = memberships.filter((workspace) => workspace.requiresOwnershipTransfer);
  const providers = [...new Set(personal.providers ?? [])];

  return {
    ownershipGatePassed: blocked.length === 0,
    blocker:
      blocked.length > 0
        ? { code: 'ownership_transfer_required', workspaceCount: blocked.length }
        : null,
    memberships,
    personalIdentity: {
      activeSessionCount: toCount(personal.active_session_count),
      providerAccountCount: toCount(personal.provider_count),
      signInMethods: ['email_code', ...(providers.includes('google') ? ['google' as const] : [])],
      connectedProviderIds: providers,
    },
    preservedWorkspaceData: {
      sites: true,
      analytics: true,
      inbox: true,
      billingFacts: true,
      integrations: true,
      apiKeys: true,
      auditHistory: true,
    },
  };
}
