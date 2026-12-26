import postgres from 'postgres';

const databaseUrl = process.env.PG_URL;
if (!databaseUrl) {
  console.error('PG_URL is required.');
  process.exit(2);
}

const pg = postgres(databaseUrl, {
  max: 1,
  idle_timeout: 5,
  max_lifetime: 10,
  prepare: false,
});

try {
  await pg.begin('read only', async (sql) => {
    const columns = await sql<{ column_name: string }[]>`
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'account_deletion_requests'
    `;
    const presentColumns = new Set(columns.map((row) => row.column_name));
    const missingColumns = [
      'id',
      'idempotency_key_hash',
      'better_auth_user_id',
      'workspace_ids',
      'state',
      'created_at',
      'completed_at',
    ].filter((name) => !presentColumns.has(name));

    const indexes = await sql<{ indexname: string }[]>`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'account_deletion_requests'
    `;
    const indexNames = new Set(indexes.map((row) => row.indexname));
    const missingIndexes = [
      'account_deletion_requests_idempotency_uq',
      'account_deletion_requests_subject_uq',
      'account_deletion_requests_created_idx',
    ].filter((name) => !indexNames.has(name));

    const expectedInvitationConstraints = [
      'invitation_inviter_id_user_id_fk',
      'invitation_invited_by_user_id_fk',
      'invitation_used_by_user_id_fk',
    ];
    const constraints = await sql<{ constraint_name: string; delete_rule: string }[]>`
      SELECT tc.constraint_name, rc.delete_rule
      FROM information_schema.table_constraints tc
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_schema = tc.constraint_schema
       AND rc.constraint_name = tc.constraint_name
      WHERE tc.table_schema = 'public'
        AND tc.table_name = 'invitation'
        AND tc.constraint_name = ANY(${expectedInvitationConstraints})
    `;
    const presentConstraints = new Set(constraints.map((row) => row.constraint_name));
    const missingInvitationConstraints = expectedInvitationConstraints.filter(
      (name) => !presentConstraints.has(name),
    );
    const wrongInvitationDeleteRules = constraints
      .filter((row) => row.delete_rule !== 'SET NULL')
      .map((row) => row.constraint_name);

    const [draftColumn] = await sql<{ is_nullable: 'YES' | 'NO' }[]>`
      SELECT is_nullable
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'inbox_drafts'
        AND column_name = 'author_user_id'
    `;
    const [stateConstraint] = await sql<{ present: boolean; definition: string | null }[]>`
      SELECT
        count(*) = 1 AS present,
        max(pg_get_constraintdef(c.oid)) AS definition
      FROM pg_constraint c
      JOIN pg_class relation ON relation.oid = c.conrelid
      JOIN pg_namespace relation_schema ON relation_schema.oid = relation.relnamespace
      WHERE relation_schema.nspname = 'public'
        AND relation.relname = 'account_deletion_requests'
        AND c.conname = 'account_deletion_requests_state_chk'
        AND c.contype = 'c'
    `;
    const [ownerGuard] = await sql<
      {
        present: boolean;
        constraint_trigger: boolean;
        deferrable: boolean;
        deferred: boolean;
        enabled: boolean;
        function_name: string | null;
      }[]
    >`
      SELECT
        count(*) = 1 AS present,
        bool_and(trigger.tgconstraint <> 0) AS constraint_trigger,
        bool_and(trigger.tgdeferrable) AS deferrable,
        bool_and(trigger.tginitdeferred) AS deferred,
        bool_and(trigger.tgenabled <> 'D') AS enabled,
        max(function.proname) AS function_name
      FROM pg_trigger trigger
      JOIN pg_class relation ON relation.oid = trigger.tgrelid
      JOIN pg_namespace relation_schema ON relation_schema.oid = relation.relnamespace
      JOIN pg_proc function ON function.oid = trigger.tgfoid
      JOIN pg_namespace function_schema ON function_schema.oid = function.pronamespace
      WHERE relation_schema.nspname = 'public'
        AND relation.relname = 'member'
        AND trigger.tgname = 'member_workspace_owner_guard'
        AND NOT trigger.tgisinternal
        AND function_schema.nspname = 'public'
    `;
    const [violations] = await sql<
      {
        workspaces_without_owner: number;
        invalid_ledger_states: number;
      }[]
    >`
      SELECT
        (
          SELECT count(*)::int
          FROM organization org
          WHERE NOT EXISTS (
            SELECT 1
            FROM member m
            WHERE m.organization_id = org.id AND m.role = 'owner'
          )
        ) AS workspaces_without_owner,
        (
          SELECT count(*)::int
          FROM account_deletion_requests
          WHERE state NOT IN ('processing', 'completed')
             OR (state = 'completed' AND completed_at IS NULL)
        ) AS invalid_ledger_states
    `;

    const result = {
      missing_columns: missingColumns,
      missing_indexes: missingIndexes,
      missing_invitation_constraints: missingInvitationConstraints,
      wrong_invitation_delete_rules: wrongInvitationDeleteRules,
      inbox_drafts_author_nullable: draftColumn?.is_nullable === 'YES',
      state_constraint_present: stateConstraint?.present === true,
      state_constraint_definition: stateConstraint?.definition ?? null,
      owner_guard_present: ownerGuard?.present === true,
      owner_guard_is_constraint_trigger: ownerGuard?.constraint_trigger === true,
      owner_guard_deferrable: ownerGuard?.deferrable === true,
      owner_guard_initially_deferred: ownerGuard?.deferred === true,
      owner_guard_enabled: ownerGuard?.enabled === true,
      owner_guard_function: ownerGuard?.function_name ?? null,
      violations,
    };
    console.log(JSON.stringify(result, null, 2));

    if (
      missingColumns.length ||
      missingIndexes.length ||
      missingInvitationConstraints.length ||
      wrongInvitationDeleteRules.length ||
      draftColumn?.is_nullable !== 'YES' ||
      !stateConstraint?.present ||
      !stateConstraint.definition?.includes(
        "state = ANY (ARRAY['processing'::text, 'completed'::text])",
      ) ||
      !ownerGuard?.present ||
      !ownerGuard?.constraint_trigger ||
      !ownerGuard?.deferrable ||
      !ownerGuard?.deferred ||
      !ownerGuard?.enabled ||
      ownerGuard?.function_name !== 'assert_workspace_has_owner' ||
      Number(violations.workspaces_without_owner) !== 0 ||
      Number(violations.invalid_ledger_states) !== 0
    ) {
      throw new Error('account deletion expand verification failed');
    }
  });
} finally {
  await pg.end();
}
