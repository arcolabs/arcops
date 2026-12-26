import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const sourceRoot = resolve(import.meta.dir, '..');

describe('login transition contract', () => {
  it('resets the anonymous document after OTP login and shares the OAuth continuation', () => {
    const login = readFileSync(resolve(sourceRoot, 'routes/login.tsx'), 'utf8');

    expect(login).toContain('window.location.replace(authContinueHref({ returnTo, orgInvite }))');
    expect(login).toContain('callbackURL: authContinueHref({ returnTo, orgInvite })');
    expect(login).not.toContain("to: orgInvite ? '/accept-invitation' : '/onboarding'");
  });

  it('keeps workspace selection outside onboarding and preserves the protected destination', () => {
    const appShell = readFileSync(resolve(sourceRoot, 'routes/_app.tsx'), 'utf8');
    const onboarding = readFileSync(resolve(sourceRoot, 'routes/onboarding.tsx'), 'utf8');

    expect(appShell).toContain('returnTo: authReturnTo');
    expect(appShell).toContain('<Navigate to="/select-workspace"');
    expect(onboarding).toContain('<Navigate to="/select-workspace"');
    expect(onboarding).not.toContain('Choose your workspace');
  });

  it('lands authenticated workspaces directly in Workspace Overview without blocking on legacy SEO wizards', () => {
    const continuation = readFileSync(resolve(sourceRoot, 'routes/auth/continue.tsx'), 'utf8');

    expect(continuation).toContain('to="/w/$workspaceSlug/overview"');
    expect(continuation).toContain('to="/onboarding"');
  });

  it('preserves an onboarding-bound returnTo through the onboarding workspace redirect', () => {
    const continuation = readFileSync(resolve(sourceRoot, 'routes/auth/continue.tsx'), 'utf8');

    // The marketing website prompt hands off /onboarding?website=… as returnTo;
    // the onboarding-status redirect must forward it or new users lose the domain.
    expect(continuation).toContain("returnTo?.startsWith('/onboarding?')");
    expect(continuation).toContain('<Navigate to={returnTo} replace />');
  });

  it('auto-inspects the website during onboarding bootstrap and lands on Workspace Overview', () => {
    const onboarding = readFileSync(resolve(sourceRoot, 'routes/onboarding.tsx'), 'utf8');

    expect(onboarding).toContain('findWorkspaceSiteByDomain');
    expect(onboarding).toContain('auto_inspect: true');
    expect(onboarding).toContain('Could not add this product to your workspace.');
    expect(onboarding).toContain('to="/w/$workspaceSlug/overview"');
  });
});
