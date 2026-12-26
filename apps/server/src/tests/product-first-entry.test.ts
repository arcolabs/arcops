import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');

function source(relativePath: string): string {
  // oxfmt owns line layout and re-wraps JSX text; these assertions pin copy
  // and code tokens, not their wrapping, so compare whitespace-collapsed.
  return readFileSync(join(ROOT, relativePath), 'utf8').replace(/\s+/g, ' ');
}

const PUBLIC_ENTRY_FILES = [
  'src/ui/brand.ts',
  'src/routes/index.tsx',
  'src/ui/marketing/header.tsx',
  'src/ui/marketing/footer.tsx',
  'src/ui/marketing/marketing-cta-link.tsx',
  'src/ui/marketing/home/hero-section.tsx',
  'src/ui/marketing/home/hero-illustration.tsx',
  'src/ui/marketing/home/aside-reference-sections.tsx',
  'src/ui/marketing/home/employee-lifecycle-demo.tsx',
  'src/ui/marketing/home/fragmentation-section.tsx',
  'src/ui/marketing/home/operations-section.tsx',
  'src/ui/marketing/home/pricing-section.tsx',
  'src/ui/marketing/pricing-offer.tsx',
  'src/ui/marketing/home/faq-section.tsx',
  'src/ui/marketing/get-started-section.tsx',
  'src/ui/marketing/closing-section.tsx',
  'src/routes/pricing.tsx',
] as const;

describe('product-first public entry contract', () => {
  it('leads with Open-Source Product Ops Control Plane for AI Agents and zero sibling/Mika leaks', () => {
    const entry = PUBLIC_ENTRY_FILES.map(source).join('\n');

    for (const claim of [
      'Open-source product ops control plane for AI agents.',
      'Self-host on GitHub',
      'Your agents run ops. You hold the approval keys.',
      'Connect your stack',
      'Connect your AI agents',
      'Approve in one tap',
      'Built for multi-product studios, isolated by default.',
      'Four operational loops, one shared truth.',
      'Action Queue',
      'Explore Arcops with AI',
      'Self-Hosted (AGPL-3.0)',
      'ClipForge',
      'CronPulse',
      'RelayKit',
      'AGPL-3.0',
      'npx skills add arcolabs/arcops',
      'docker compose up -d',
    ]) {
      expect(entry).toContain(claim);
    }

    for (const staleClaim of [
      'Meet Mika',
      'Tell Mika',
      "Mika's Computer",
      'Mika’s Computer',
      'AI Product Operations Employee',
      'legacy-avatar.png',
      'legacy-computer-desktop.webp',
      'One AI employee for every product you run.',
      'One Mika. A distinct memory for every product.',
      'InvoiceApp',
      'ThumbnailStudio',
    ]) {
      expect(entry).not.toContain(staleClaim);
    }
  });

  it('keeps the work loop and execution boundary explicit', () => {
    const lifecycle = source('src/ui/marketing/home/employee-lifecycle-demo.tsx');
    const memory = source('src/ui/marketing/home/fragmentation-section.tsx');
    const faq = source('src/ui/marketing/home/faq-section.tsx');
    const footer = source('src/ui/marketing/footer.tsx');

    for (const stage of ['Connect your stack', 'Connect your AI agents', 'Approve in one tap']) {
      expect(lifecycle).toContain(`label: '${stage}'`);
    }
    expect(lifecycle).toContain('Approved by you');
    expect(memory).toContain('Isolated product context');
    expect(memory).toContain('Guardrail');
    expect(memory).toContain('ClipForge');
    expect(memory).toContain('CronPulse');
    expect(faq).toContain('Can I self-host Arcops for free?');
    expect(faq).toContain('AGPL-3.0');
    expect(faq).not.toContain('mkt-faq-ask');
    expect(footer).toContain('Explore Arcops with AI');
  });

  it('labels illustrative proof and avoids unsupported causality', () => {
    const illustration = source('src/ui/marketing/home/hero-illustration.tsx');

    expect(illustration).toContain(
      'Interactive preview of the Arcops product ops control plane across ClipForge, CronPulse, and RelayKit',
    );
    expect(illustration).toContain('Action Queue');
    expect(illustration).toContain('Connect apps');
    expect(illustration).not.toContain('guaranteed result');
    expect(illustration).not.toContain('caused by Arcops');
  });

  it('publishes Self-Hosted AGPL-3.0 alongside plugin-store-friendly Cloud ($0 Free / $19 / $49 / $99) tiers and Tool Credits', () => {
    const pricing = source('src/ui/marketing/pricing-offer.tsx');
    const homePricing = source('src/ui/marketing/home/pricing-section.tsx');
    const route = source('src/routes/pricing.tsx');

    expect(route).toContain('SelfHostCallout');
    expect(route).toContain('PricingOfferCard');
    expect(route).toContain('ManagedToolCreditsSection');
    expect(homePricing).toContain('SelfHostCallout');
    expect(homePricing).toContain('PricingOfferCard');
    expect(homePricing).toContain('ManagedToolCreditsSection');

    // Default /pricing must render new pricing without ?v2=1 gate
    expect(route).not.toContain('isV2Preview');

    for (const token of [
      'Self-Hosted (AGPL-3.0)',
      'Cloud Free',
      '$0',
      '25k events/mo',
      'Starter',
      '$19',
      '$15/mo billed annually',
      '$5/mo bundled Tool Credits',
      'Growth',
      '$49',
      '$39/mo billed annually',
      '$15/mo bundled Tool Credits',
      'Studio',
      '$99',
      '$79/mo billed annually',
      '$35/mo bundled Tool Credits',
      'Up to 30 active products',
      '$10',
      '$25',
      '$100',
    ]) {
      expect(pricing).toContain(token);
    }

    const styles = source('src/ui/marketing/marketing.css');
    expect(styles).toContain(
      '.mkt-plan-compare:has(> :only-child) { max-width: 440px; grid-template-columns: minmax(0, 1fr); }',
    );
  });

  it('uses one activation promise across the public path', () => {
    const header = source('src/ui/marketing/header.tsx');
    const hero = source('src/ui/marketing/home/hero-section.tsx');
    const stage = source('src/ui/marketing/home/product-stage.tsx');
    const getStarted = source('src/ui/marketing/get-started-section.tsx');

    expect(header).toContain('Get started');
    expect(header).toContain('MCP &amp; Agents');
    expect(header).toContain('Docs');
    expect(header).toContain('https://github.com/arcolabs/arcops');
    expect(hero).toContain('Start free on Cloud');
    expect(hero).toContain('ProductStage');
    expect(hero).toContain('AiClientMark');
    expect(stage).toContain('Web Control Plane');
    expect(stage).toContain('Inside AI Agents (MCP)');
    expect(getStarted).toContain('Connect your first product in under two minutes.');
    expect(getStarted).toContain('/onboarding?website=');
    expect(getStarted).toContain('&audit=1');
    expect(getStarted).toContain('mkt-cta-floating-input');
  });

  it('uses assisted setup and direct workspace onboarding without legacy organic work-cards', () => {
    const onboarding = source('src/routes/onboarding.tsx');
    const githubSetup = source('src/ui/site-dashboard/github-integration.tsx');

    expect(onboarding).toContain('findWorkspaceSiteByDomain');
    expect(onboarding).toContain('/w/$workspaceSlug/overview');
    expect(onboarding).not.toContain('/organic/work-cards');
    expect(onboarding).not.toContain('OrganicSourceMappingEditor');

    for (const assistedContract of [
      'Release readiness',
      'Arcops owns the boundary',
      'Setup continues automatically',
      'Execution runtime',
      'Operator setup',
      'editingSource && (',
    ]) {
      expect(githubSetup).toContain(assistedContract);
    }
  });
});
