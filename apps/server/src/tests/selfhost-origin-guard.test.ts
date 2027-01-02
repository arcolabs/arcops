import { describe, expect, it } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { buildAgentInstallPrompt, buildAgentInstallText } from '@/lib/agent-install';
import { buildLlmsFullTxt, buildLlmsTxt } from '@/lib/docs/llms';
import { DOCS_PAGES, getDocPage, rewriteDocsMarkdownForOrigin } from '@/lib/docs/pages';
import { isSelfHosted } from '@/lib/features/contracts';
import { readPlatformBillingConfig } from '@/lib/platform-billing/contracts';
import { canonicalHostRedirect } from '@/server/canonical-host';
import {
  CLOUD_ORIGIN,
  isCloudOrigin,
  resolveRuntimeOrigin,
  SELF_HOSTED_FALLBACK_ORIGIN,
} from '@/ui/runtime-origin';

const SERVER_SRC_DIR = resolve(import.meta.dir, '..');
const SITE_DASHBOARD_DIR = join(SERVER_SRC_DIR, 'ui', 'site-dashboard');
const API_KEYS_ROUTE_PATH = join(SERVER_SRC_DIR, 'routes', 'api', 'auth', 'api-keys', 'index.ts');

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (
      (entry.endsWith('.ts') || entry.endsWith('.tsx')) &&
      !entry.includes('.test.') &&
      !entry.endsWith('.d.ts')
    ) {
      out.push(full);
    }
  }
  return out;
}

describe('self-hosted origin static guard', () => {
  it('has zero hardcoded https://arcops.cc/t.js or https://arcops.cc/api/mcp in ui/site-dashboard/**', () => {
    const forbidden = [
      'https://arcops.cc/t.js',
      'https://arcops.cc/api/mcp',
      'https://arcops.cc/api/payments/webhook',
    ];
    const violations: string[] = [];

    for (const file of walkSourceFiles(SITE_DASHBOARD_DIR)) {
      const content = readFileSync(file, 'utf8');
      for (const needle of forbidden) {
        if (content.includes(needle)) {
          violations.push(`${relative(SERVER_SRC_DIR, file)} contains "${needle}"`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('mints API keys with deterministic arcsh_ prefix when self-hosted mode is active', () => {
    const routeSrc = readFileSync(API_KEYS_ROUTE_PATH, 'utf8');
    expect(routeSrc).toContain("SELF_HOSTED_API_KEY_PREFIX = 'arcsh_'");
    expect(routeSrc).toContain('isSelfHostedMode()');
    expect(routeSrc).toContain('prefix: selfHostedPrefix');
  });

  it('always emits explicit --api <resolvedApiOrigin> (never --cloud) in agents-view CLI onboarding', () => {
    const agentsViewSrc = readFileSync(join(SITE_DASHBOARD_DIR, 'agents-view.tsx'), 'utf8');
    expect(agentsViewSrc).toContain('--api ${resolvedApiOrigin}');
    expect(agentsViewSrc).not.toContain('--cloud');
    expect(agentsViewSrc).not.toMatch(/Kai[’']s Mac/);

    const workspaceSettingsSrc = readFileSync(
      join(SERVER_SRC_DIR, 'ui', 'workspace-settings.tsx'),
      'utf8',
    );
    expect(workspaceSettingsSrc).not.toMatch(/Kai[’']s Mac/);
    expect(workspaceSettingsSrc).toContain('buildAgentInstallPrompt(resolveRuntimeOrigin())');
  });

  it('rewrites /agent-install.txt, /llms.txt, and /llms-full.txt to self-hosted origins with zero cloud endpoints', () => {
    const origin = 'https://ops.acme.internal';

    const prompt = buildAgentInstallPrompt(origin);
    expect(prompt).toContain(`${origin}/agent-install.txt`);
    expect(prompt).not.toContain('arcops.cc');

    const installTxt = buildAgentInstallText(origin);
    expect(installTxt).toContain(`arcops auth login --token <key> --api ${origin}`);
    expect(installTxt).toContain(`"api":"${origin}"`);
    expect(installTxt).toContain(`Documentation: ${origin}/agent-install.txt`);
    expect(installTxt).not.toContain('arcops.cc');

    const llmsTxt = buildLlmsTxt(origin);
    expect(llmsTxt).toContain(`${origin}/api/mcp/connector`);
    expect(llmsTxt).toContain(`${origin}/api/mcp`);
    expect(llmsTxt).not.toContain('https://arcops.cc/api/mcp');

    const llmsFullTxt = buildLlmsFullTxt(origin);
    expect(llmsFullTxt).toContain(`${origin}/t.js`);
    expect(llmsFullTxt).not.toContain('https://arcops.cc/t.js');
    expect(llmsFullTxt).not.toContain('https://arcops.cc/api/mcp');
  });

  it('treats ARCOPS_SELF_HOSTED=true identically to ARCOPS_SELF_HOSTED=1 across gates', () => {
    expect(isSelfHosted({ ARCOPS_SELF_HOSTED: 'true' })).toBe(true);
    expect(isSelfHosted({ ARCOPS_SELF_HOSTED: '1' })).toBe(true);
    expect(
      readPlatformBillingConfig({
        ARCOPS_SELF_HOSTED: 'true',
        ARCOPS_CHECKOUT_ENABLED: '1',
        ARCOPS_BILLING_ENFORCEMENT_ENABLED: '1',
      }),
    ).toMatchObject({ checkoutEnabled: false, enforcementEnabled: false });

    const prevSelfHosted = process.env.ARCOPS_SELF_HOSTED;
    const prevCanonical = process.env.CANONICAL_HOST;
    try {
      process.env.ARCOPS_SELF_HOSTED = 'true';
      process.env.CANONICAL_HOST = 'arcops.cc';
      expect(canonicalHostRedirect(new Request('https://www.arcops.cc/'))).toBeNull();
    } finally {
      if (prevSelfHosted === undefined) delete process.env.ARCOPS_SELF_HOSTED;
      else process.env.ARCOPS_SELF_HOSTED = prevSelfHosted;
      if (prevCanonical === undefined) delete process.env.CANONICAL_HOST;
      else process.env.CANONICAL_HOST = prevCanonical;
    }
  });
});

describe('resolveRuntimeOrigin', () => {
  it('prefers browser window origin over BETTER_AUTH_URL and fallbacks', () => {
    expect(
      resolveRuntimeOrigin({
        windowOrigin: 'https://ops.acme.internal/',
        env: { BETTER_AUTH_URL: 'https://other.example.com', ARCOPS_SELF_HOSTED: '1' },
        fallback: CLOUD_ORIGIN,
      }),
    ).toBe('https://ops.acme.internal');
  });

  it('uses normalized BETTER_AUTH_URL during SSR', () => {
    expect(
      resolveRuntimeOrigin({
        windowOrigin: null,
        env: { BETTER_AUTH_URL: 'https://ops.example.com/login', ARCOPS_SELF_HOSTED: '1' },
      }),
    ).toBe('https://ops.example.com');
  });

  it('never silently falls back to https://arcops.cc in self-hosted SSR mode', () => {
    expect(
      resolveRuntimeOrigin({
        windowOrigin: null,
        env: { ARCOPS_SELF_HOSTED: '1' },
      }),
    ).toBe(SELF_HOSTED_FALLBACK_ORIGIN);

    expect(
      resolveRuntimeOrigin({
        windowOrigin: null,
        env: { ARCOPS_SELF_HOSTED: 'true' },
        fallback: CLOUD_ORIGIN,
      }),
    ).toBe(SELF_HOSTED_FALLBACK_ORIGIN);

    expect(
      resolveRuntimeOrigin({
        windowOrigin: null,
        env: { ARCOPS_SELF_HOSTED: '1' },
        fallback: 'https://custom.selfhost.local/',
      }),
    ).toBe('https://custom.selfhost.local');
  });

  it('keeps https://arcops.cc default for cloud SSR when BETTER_AUTH_URL is unset', () => {
    expect(resolveRuntimeOrigin({ windowOrigin: null, env: {} })).toBe(CLOUD_ORIGIN);
    expect(isCloudOrigin('https://arcops.cc')).toBe(true);
    expect(isCloudOrigin('https://ops.example.com')).toBe(false);
  });
});

describe('self-hosted docs origin rewriting', () => {
  it('keeps cloud arcops.cc docs completely unchanged', () => {
    for (const rawPage of DOCS_PAGES) {
      const cloudPage = getDocPage(rawPage.slug, CLOUD_ORIGIN);
      expect(cloudPage).not.toBeNull();
      expect(cloudPage!.markdown).toBe(rawPage.markdown);
    }
  });

  it('rewrites tracker, MCP, events, daemon, and CLI login snippets to the live self-hosted origin', () => {
    const origin = 'https://ops.example.com';

    const quickstart = getDocPage('index', origin)!;
    expect(quickstart.markdown).toContain(
      '<script defer src="https://ops.example.com/t.js" data-site="YOUR_SITE_ID"></script>',
    );
    expect(quickstart.markdown).toContain('https://ops.example.com/api/mcp/connector');
    expect(quickstart.markdown).toContain(
      'arcops auth login --token <your-api-key> --api https://ops.example.com',
    );
    expect(quickstart.markdown).not.toContain('https://arcops.cc/t.js');
    expect(quickstart.markdown).not.toContain('https://arcops.cc/api/mcp/connector');
    // Arcops Cloud product reference link remains intact.
    expect(quickstart.markdown).toContain('[Arcops Cloud](https://arcops.cc)');

    const cli = getDocPage('cli', origin)!;
    expect(cli.markdown).toContain(
      'arcops auth login --token <api-key> --api https://ops.example.com',
    );
    expect(cli.markdown).toContain('POST https://ops.example.com/api/mcp');
    expect(cli.markdown).toContain('"api":"https://ops.example.com"');
    expect(cli.markdown).toContain('https://ops.example.com/agent-install.txt');
    expect(cli.markdown).not.toContain('https://arcops.cc/api/mcp');
    expect(cli.markdown).not.toContain('"api":"https://arcops.cc"');

    const connector = getDocPage('connector', origin)!;
    expect(connector.markdown).toContain('https://ops.example.com/api/mcp/connector');
    expect(connector.markdown).not.toContain('https://arcops.cc/api/mcp/connector');

    const integrations = getDocPage('integrations', origin)!;
    expect(integrations.markdown).toContain(
      '<script defer src="https://ops.example.com/t.js" data-site="YOUR_SITE_ID"></script>',
    );
    expect(integrations.markdown).toContain(
      'curl -X POST https://ops.example.com/api/sites/12/events',
    );
    expect(integrations.markdown).not.toContain('https://arcops.cc/t.js');

    const permissions = getDocPage('permissions', origin)!;
    expect(permissions.markdown).toContain('https://ops.example.com/api/mcp/connector');

    // Managed Tool Credits intentionally proxies to Arcops Cloud and must stay untouched.
    const toolCredits = getDocPage('tool-credits', origin)!;
    expect(toolCredits.markdown).toContain('ARCOPS_TOOL_URL=https://arcops.cc');
    expect(toolCredits.markdown).toContain('https://arcops.cc/api/managed-tools/execute');
  });

  it('handles localhost self-hosted origin cleanly when BETTER_AUTH_URL is unset', () => {
    const rewritten = rewriteDocsMarkdownForOrigin(
      '<script defer src="https://arcops.cc/t.js" data-site="1"></script>\narcops auth login --token <api-key>',
      SELF_HOSTED_FALLBACK_ORIGIN,
    );
    expect(rewritten).toContain('src="http://localhost:8080/t.js"');
    expect(rewritten).toContain('arcops auth login --token <api-key> --api http://localhost:8080');
  });
});
