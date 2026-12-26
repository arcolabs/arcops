import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  OPS_PULSE_APP_ONLY_META,
  OPS_PULSE_APP_URI,
  OPS_PULSE_MIME_TYPE,
  OPS_PULSE_RESOURCE_META,
  OPS_PULSE_TOOL_META,
  renderOpsPulseAppHtml,
} from './ops-pulse-html';

const repoRoot = resolve(import.meta.dir, '../../../../..');

describe('Arcops Pulse MCP App (SEP-1865)', () => {
  test('exports valid URI, MIME type, CSP, and Antigravity entrypoints', () => {
    expect(OPS_PULSE_APP_URI).toBe('ui://arcops/ops-pulse.html');
    expect(OPS_PULSE_MIME_TYPE).toBe('text/html;profile=mcp-app');

    expect(OPS_PULSE_TOOL_META.ui.resourceUri).toBe(OPS_PULSE_APP_URI);
    expect(OPS_PULSE_TOOL_META['ui/resourceUri']).toBe(OPS_PULSE_APP_URI);
    expect(OPS_PULSE_TOOL_META['com.google.antigravity/ui'].entrypoints).toEqual([
      { type: 'aux_pane', title: 'Arcops Pulse', hideFloatingComposer: true },
      { type: 'global', title: 'Arcops Pulse' },
    ]);

    expect(OPS_PULSE_RESOURCE_META.ui.csp).toEqual({
      connectDomains: [],
      resourceDomains: [],
      frameDomains: [],
      baseUriDomains: [],
    });
    expect(OPS_PULSE_RESOURCE_META['com.google.antigravity/ui'].scrollable).toBe(false);
    expect(OPS_PULSE_APP_ONLY_META.ui.visibility).toEqual(['app']);
  });

  test('renders self-contained HTML under 100 KB with valid SEP-1865 handshake and JS syntax', () => {
    const html = renderOpsPulseAppHtml();
    const bytes = Buffer.byteLength(html, 'utf8');
    expect(bytes).toBeGreaterThan(2_000);
    expect(bytes).toBeLessThan(100 * 1024);

    // Zero external URLs so default CSP (`default-src 'none'`) works cleanly.
    expect(html).not.toMatch(/https?:\/\//i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=/i);

    // No browser storage assumptions inside opaque/ephemeral iframe.
    expect(html).not.toMatch(/\b(localStorage|sessionStorage|indexedDB|document\.cookie)\b/);

    // SEP-1865 lifecycle & host CSS variables.
    for (const method of [
      'ui/initialize',
      'ui/notifications/initialized',
      'ui/notifications/tool-input',
      'ui/notifications/tool-result',
      'ui/notifications/host-context-changed',
      'ui/notifications/size-changed',
      'app_manage_pending_draft',
      'get_ops_pulse',
      'editBaseSha256',
      'rejectBaseSha256',
      'expectedBodySha256',
      '--color-background-primary',
      '--color-text-primary',
      '--color-border-primary',
      '--font-sans',
    ]) {
      expect(html).toContain(method);
    }

    // No monetization or pricing copy inside the MCP App UI.
    expect(html).not.toMatch(/\b(pricing|credits?|trial|upgrade|subscribe|subscription)\b/i);

    // Ensure inline script parses cleanly as valid JavaScript.
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    expect(scriptMatch).not.toBeNull();
    expect(() => new Function(scriptMatch![1])).not.toThrow();
  });
});

describe('4-Store Plugin Packaging & Registry Manifests', () => {
  test('shared plugin directory satisfies Antigravity, Claude, and Cursor rules', () => {
    const pluginsDir = resolve(repoRoot, 'distribution/plugins');
    expect(existsSync(resolve(pluginsDir, '.mcp.json'))).toBe(false);
    expect(existsSync(resolve(pluginsDir, 'mcp.json'))).toBe(false);

    const claude = JSON.parse(
      readFileSync(resolve(pluginsDir, '.claude-plugin/plugin.json'), 'utf8'),
    );
    expect(claude.author?.name).toBe('Arcops');
    expect(claude.network).toBeUndefined();
    expect(claude.mcpServers?.arcops?.url).toBe('https://arcops.cc/api/mcp/connector');

    const agy = JSON.parse(
      readFileSync(resolve(pluginsDir, '.antigravity-plugin/plugin.json'), 'utf8'),
    );
    expect(agy.displayName).toBe('Arcops');
    expect(agy.displayName).not.toMatch(/\b(plugin|mcp)\b/i);
    expect(agy.category).toBeUndefined();
    expect(agy.description.length).toBeGreaterThanOrEqual(120);
    expect(agy.description.length).toBeLessThanOrEqual(160);
    expect(agy.suggestedPrompts).toHaveLength(3);
    expect(agy.author?.name).toBe('Arcops');

    const agyMcp = JSON.parse(readFileSync(resolve(pluginsDir, 'mcp_config.json'), 'utf8'));
    expect(agyMcp.mcpServers?.arcops?.serverUrl).toBe('https://arcops.cc/api/mcp/connector');

    const cursor = JSON.parse(
      readFileSync(resolve(pluginsDir, '.cursor-plugin/plugin.json'), 'utf8'),
    );
    expect(cursor.mcpServers).toBe('./.cursor-plugin/mcp.json');
    expect(cursor.author?.name).toBe('Arcops');

    const cursorMcp = JSON.parse(
      readFileSync(resolve(pluginsDir, '.cursor-plugin/mcp.json'), 'utf8'),
    );
    expect(cursorMcp.mcpServers?.arcops?.url).toBe('https://arcops.cc/api/mcp/connector');

    const skill = readFileSync(resolve(pluginsDir, 'skills/arcops/SKILL.md'), 'utf8');
    expect(skill).not.toMatch(/\b(claude|anthropic)\b/i);
    expect(skill).toMatch(/^---\nname: arcops\ndescription: (?:"[^"]+"|'[^']+')\n---\n/);

    const openaiSkill = readFileSync(
      resolve(repoRoot, 'distribution/openai/skills/arcops/SKILL.md'),
      'utf8',
    );
    expect(openaiSkill).toBe(skill);
  });

  test('server.json and registry manifests stay compliant', () => {
    const serverJson = JSON.parse(readFileSync(resolve(repoRoot, 'server.json'), 'utf8'));
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
    expect(serverJson.remotes[0].url).toBe('https://arcops.cc/api/mcp/connector');

    const cline = JSON.parse(
      readFileSync(resolve(repoRoot, 'distribution/registries/cline/entry.json'), 'utf8'),
    );
    expect(cline.id).toBe('arcops');
    expect(cline.verified).toBe(false);
    expect(cline.featured).toBe(false);
    expect(cline.install?.args).toEqual([
      'arcops',
      '--transport',
      'http',
      'https://arcops.cc/api/mcp/connector',
    ]);

    const dockerTools = JSON.parse(
      readFileSync(resolve(repoRoot, 'distribution/registries/docker/tools.json'), 'utf8'),
    );
    expect(dockerTools).toHaveLength(14);
  });
});
