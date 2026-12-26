import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { siteContextNodes, siteContextNodeVersions } from '@/db/schema/site-context';

describe('site-context schema decoupling (#526)', () => {
  test('siteContextNodeVersions keeps nullable agentRunId without an agent_runs foreign key', () => {
    const cfg = getTableConfig(siteContextNodeVersions);
    const agentRunCol = cfg.columns.find((col) => col.name === 'agent_run_id');
    expect(agentRunCol).toBeDefined();
    expect(agentRunCol?.notNull).toBe(false);

    const fkTargets = cfg.foreignKeys.map((fk) => fk.reference().foreignTable);
    const fkNames = cfg.foreignKeys.map((fk) => fk.getName());
    expect(fkNames).not.toContain('site_context_node_versions_agent_run_id_agent_runs_id_fk');
    expect(fkTargets.some((t) => getTableConfig(t).name === 'agent_runs')).toBe(false);
    expect(fkTargets.some((t) => getTableConfig(t).name === 'site_context_nodes')).toBe(true);
  });

  test('write_policy checks allow human_review, system_sync, ci_sync, and rolling-compat employee_auto', () => {
    const nodesCfg = getTableConfig(siteContextNodes);
    const versionsCfg = getTableConfig(siteContextNodeVersions);
    expect(nodesCfg.checks.map((c) => c.name)).toContain('site_context_nodes_write_policy');
    expect(versionsCfg.checks.map((c) => c.name)).toContain(
      'site_context_node_versions_write_policy',
    );

    const schemaSrc = readFileSync(join(import.meta.dir, '../db/schema/site-context.ts'), 'utf8');
    expect(schemaSrc).toContain("'human_review','system_sync','ci_sync','employee_auto'");
  });

  test('forward migration 0110 safely backfills employee_auto before recreating CHECK constraints', () => {
    const sqlPath = join(
      import.meta.dir,
      '../db/migrations/0110_site_context_decouple_write_policy.sql',
    );
    const migrationSql = readFileSync(sqlPath, 'utf8');

    const dropVersionsCheckIdx = migrationSql.indexOf(
      'DROP CONSTRAINT "site_context_node_versions_write_policy"',
    );
    const dropNodesCheckIdx = migrationSql.indexOf(
      'DROP CONSTRAINT "site_context_nodes_write_policy"',
    );
    const dropFkIdx = migrationSql.indexOf(
      'DROP CONSTRAINT "site_context_node_versions_agent_run_id_agent_runs_id_fk"',
    );
    const updateNodesIdx = migrationSql.indexOf(
      'UPDATE "site_context_nodes" SET "write_policy" = \'system_sync\' WHERE "write_policy" = \'employee_auto\'',
    );
    const updateVersionsIdx = migrationSql.indexOf(
      'UPDATE "site_context_node_versions" SET "write_policy" = \'system_sync\' WHERE "write_policy" = \'employee_auto\'',
    );
    const addVersionsCheckIdx = migrationSql.indexOf(
      "ADD CONSTRAINT \"site_context_node_versions_write_policy\" CHECK (\"site_context_node_versions\".\"write_policy\" IN ('human_review','system_sync','ci_sync','employee_auto'))",
    );
    const addNodesCheckIdx = migrationSql.indexOf(
      "ADD CONSTRAINT \"site_context_nodes_write_policy\" CHECK (\"site_context_nodes\".\"write_policy\" IN ('human_review','system_sync','ci_sync','employee_auto'))",
    );

    expect(dropVersionsCheckIdx).toBeGreaterThanOrEqual(0);
    expect(dropNodesCheckIdx).toBeGreaterThanOrEqual(0);
    expect(dropFkIdx).toBeGreaterThanOrEqual(0);
    expect(updateNodesIdx).toBeGreaterThan(dropNodesCheckIdx);
    expect(updateVersionsIdx).toBeGreaterThan(dropVersionsCheckIdx);
    expect(addVersionsCheckIdx).toBeGreaterThan(updateVersionsIdx);
    expect(addNodesCheckIdx).toBeGreaterThan(updateNodesIdx);
  });

  test('site-context runtime and callers use system_sync instead of employee_auto', () => {
    const libSrc = readFileSync(join(import.meta.dir, './site-context.ts'), 'utf8');
    expect(libSrc).toContain(
      "export type ContextWritePolicy = 'human_review' | 'system_sync' | 'ci_sync';",
    );
    expect(libSrc).toContain("writePolicy: 'system_sync'");
    expect(libSrc).not.toContain("'employee_auto'");
  });
});
