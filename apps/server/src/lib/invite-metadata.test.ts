// INV-1 (KEH-178) — pure unit tests for the invite metadata contract and slug
// derivation. Imports the DB-FREE invite-metadata module only: CI runs without
// DATABASE_URL, and src/db/client.ts throws at import when it is missing (bun
// shares one module registry across test files — a transitive db import here
// would make this suite order-dependent). DB-backed paths are covered by
// auth.invite-only.pg.test.ts against real Postgres.

import { describe, expect, it } from 'bun:test';
import { inviteMetadataSchema, parseInviteMetadata, slugifyOrgName } from '@/lib/invite-metadata';

describe('parseInviteMetadata', () => {
  it('parses a JSON string carrying the full contract', () => {
    const meta = parseInviteMetadata(
      JSON.stringify({ orgName: 'Acme Ops', orgSlug: 'acme-ops', role: 'owner' }),
    );
    expect(meta).toEqual({ orgName: 'Acme Ops', orgSlug: 'acme-ops', role: 'owner' });
  });

  it('accepts an already-parsed object (plugin type claims Record)', () => {
    const meta = parseInviteMetadata({ orgName: 'Acme' });
    expect(meta).toEqual({ orgName: 'Acme' });
  });

  it('returns null for absent metadata (user-only signup shape)', () => {
    expect(parseInviteMetadata(null)).toBeNull();
    expect(parseInviteMetadata(undefined)).toBeNull();
  });

  it('returns null for non-JSON strings', () => {
    expect(parseInviteMetadata('not json{')).toBeNull();
  });

  it('returns null when orgName is missing or empty', () => {
    expect(parseInviteMetadata(JSON.stringify({ orgSlug: 'x' }))).toBeNull();
    expect(parseInviteMetadata(JSON.stringify({ orgName: '   ' }))).toBeNull();
  });

  it('returns null when role is anything but owner', () => {
    expect(parseInviteMetadata(JSON.stringify({ orgName: 'A', role: 'member' }))).toBeNull();
    expect(parseInviteMetadata(JSON.stringify({ orgName: 'A', role: 'admin' }))).toBeNull();
  });

  it('rejects malformed orgSlug but the schema itself documents the shape', () => {
    expect(inviteMetadataSchema.safeParse({ orgName: 'A', orgSlug: 'Bad Slug!' }).success).toBe(
      false,
    );
    expect(inviteMetadataSchema.safeParse({ orgName: 'A', orgSlug: '-leading' }).success).toBe(
      false,
    );
    expect(inviteMetadataSchema.safeParse({ orgName: 'A', orgSlug: 'ok-slug-1' }).success).toBe(
      true,
    );
  });
});

describe('slugifyOrgName', () => {
  it('lowercases and dashes non-alphanumerics', () => {
    expect(slugifyOrgName('Acme Ops Ltd.')).toBe('acme-ops-ltd');
  });

  it('collapses separators and trims edges', () => {
    expect(slugifyOrgName('  --Foo__Bar--  ')).toBe('foo-bar');
  });

  it('falls back to org when nothing slug-safe remains', () => {
    expect(slugifyOrgName('组织名')).toBe('org');
    expect(slugifyOrgName('!!!')).toBe('org');
  });

  it('caps length at 50 chars without a trailing dash', () => {
    const slug = slugifyOrgName('a'.repeat(60) + '-' + 'b'.repeat(10));
    expect(slug.length).toBeLessThanOrEqual(50);
    expect(slug.endsWith('-')).toBe(false);
  });
});
