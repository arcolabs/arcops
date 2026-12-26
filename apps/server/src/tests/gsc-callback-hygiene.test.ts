import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('GSC OAuth callback safety contract', () => {
  test('never revokes rejected candidates and resolves the return path before token exchange', () => {
    const source = readFileSync(
      path.join(import.meta.dir, '../routes/api/auth/google/callback.ts'),
      'utf8',
    );

    expect(source).not.toContain('revokeGoogleOAuthToken');
    expect(source).not.toContain('recordGscOAuthCleanup');
    expect(source.indexOf('returnPath = await canonicalWorkspacePath(')).toBeGreaterThan(-1);
    expect(source.indexOf('const tokens = await exchangeCodeForTokens')).toBeGreaterThan(
      source.indexOf('returnPath = await canonicalWorkspacePath('),
    );
  });
});
