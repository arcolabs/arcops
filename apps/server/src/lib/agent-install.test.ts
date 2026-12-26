import { describe, expect, test } from 'bun:test';
import {
  AGENT_INSTALL_PROMPT,
  AGENT_INSTALL_TEXT,
  AGENT_ONBOARD_PRODUCT_PROMPT,
} from '@/lib/agent-install';

describe('agent-install v2 copy', () => {
  test('removes all Mika v1 references', () => {
    expect(AGENT_INSTALL_TEXT).not.toMatch(/mika/i);
    expect(AGENT_INSTALL_PROMPT).not.toMatch(/mika/i);
    expect(AGENT_ONBOARD_PRODUCT_PROMPT).not.toMatch(/mika/i);
    expect(AGENT_INSTALL_PROMPT).toContain('https://arcops.cc/agent-install.txt');
    expect(AGENT_ONBOARD_PRODUCT_PROMPT).toContain('arcops site onboard <domain> --output json');
  });

  test('covers CLI install, interactive coding agent workflow, support daemon, and product onboarding', () => {
    expect(AGENT_INSTALL_TEXT).toContain('npm install -g @arcolab/arcops');
    expect(AGENT_INSTALL_TEXT).toContain('arcops auth login --token <key>');
    expect(AGENT_INSTALL_TEXT).toContain('npx skills add arcolabs/arcops --skill arcops -g');
    expect(AGENT_INSTALL_TEXT).toContain('arcops auth status');
    expect(AGENT_INSTALL_TEXT).toContain('arcops site ls');
    expect(AGENT_INSTALL_TEXT).toContain('arcops inbox ls <site>');
    expect(AGENT_INSTALL_TEXT).toContain('arcops facts show <site>');

    expect(AGENT_INSTALL_TEXT).toContain('agent_runtime');
    expect(AGENT_INSTALL_TEXT).toContain('chmod 600 ~/.arcops/daemon-<site>.json');
    expect(AGENT_INSTALL_TEXT).toContain('arcops daemon --token-file ~/.arcops/daemon-<site>.json');
    expect(AGENT_INSTALL_TEXT).not.toContain('arcops daemon --site');
    expect(AGENT_INSTALL_TEXT).toContain('--diag-cmd');

    expect(AGENT_INSTALL_TEXT).toContain('4. Onboard a New Product');
    expect(AGENT_INSTALL_TEXT).toContain('arcops site onboard <domain> --output json');
  });
});
