import { CheckIcon, MinusIcon } from '@phosphor-icons/react';
import { Link } from '@tanstack/react-router';
import { useState } from 'react';

export type PricingBillingInterval = 'month' | 'year';

export type PricingTier = {
  id: 'cloud_free' | 'starter_v2' | 'growth_v2' | 'studio_v2';
  name: string;
  badge?: string;
  featured?: boolean;
  price: string;
  annualPrice?: string;
  period: string;
  billingSubtext: string;
  annualNote?: string;
  annualTotalSubtext?: string;
  description: string;
  leadIn: string;
  features: readonly string[];
  ctaLabel: string;
  returnTo: string;
};

export const PRICING_TIERS: readonly PricingTier[] = [
  {
    id: 'cloud_free',
    name: 'Cloud Free',
    badge: 'Plugin store',
    price: '$0',
    period: '/ month',
    billingSubtext: 'Free forever · 25k events/mo',
    description:
      'Plugin-store entry for Claude, ChatGPT, Codex, Antigravity, and Cursor. Full read MCP/CLI and draft-only inbox.',
    leadIn: 'Includes:',
    features: [
      '1 product · 1 member · 25k events/mo',
      'Analytics, GSC, Bing, Yandex & AI Search',
      'Server-verified Stripe revenue attribution',
      'Full Read MCP/CLI + Draft-only Support Inbox',
    ],
    ctaLabel: 'Start free',
    returnTo: '/onboarding?plan=cloud_free',
  },
  {
    id: 'starter_v2',
    name: 'Starter',
    price: '$19',
    annualPrice: '$15',
    period: '/ month',
    billingSubtext: 'Billed monthly',
    annualNote: '$15/mo billed annually',
    annualTotalSubtext: 'Billed $180 / year',
    description:
      'Run up to 3 products with outbound Email + Telegram Support, arcops daemon, and bundled Tool Credits.',
    leadIn: 'Everything in Cloud Free, plus:',
    features: [
      'Up to 3 active products',
      'Unified Email + Telegram Inbox (custom domain + @arcops.cc)',
      'arcops daemon with human approval gates',
      '$5/mo bundled Tool Credits',
    ],
    ctaLabel: 'Choose Starter',
    returnTo: '/onboarding?plan=starter_v2',
  },
  {
    id: 'growth_v2',
    name: 'Growth',
    badge: 'Most popular',
    featured: true,
    price: '$49',
    annualPrice: '$39',
    period: '/ month',
    billingSubtext: 'Billed monthly',
    annualNote: '$39/mo billed annually',
    annualTotalSubtext: 'Billed $468 / year',
    description:
      'Operate up to 10 products with multi-member RBAC, per-product agent key isolation, and team alert routing.',
    leadIn: 'Everything in Starter, plus:',
    features: [
      'Up to 10 active products',
      'Multi-member RBAC',
      'Per-product agent key isolation (read < write < send)',
      '$15/mo bundled Tool Credits',
    ],
    ctaLabel: 'Choose Growth',
    returnTo: '/onboarding?plan=growth_v2',
  },
  {
    id: 'studio_v2',
    name: 'Studio',
    price: '$99',
    annualPrice: '$79',
    period: '/ month',
    billingSubtext: 'Billed monthly',
    annualNote: '$79/mo billed annually',
    annualTotalSubtext: 'Billed $948 / year',
    description:
      'Multi-product studio scale up to 30 products with full team RBAC, highest limits, and bundled Tool Credits.',
    leadIn: 'Everything in Growth, plus:',
    features: [
      'Up to 30 active products',
      'Full team RBAC & highest event limits',
      'Dedicated per-product keys & custom domain mail',
      '$35/mo bundled Tool Credits',
    ],
    ctaLabel: 'Choose Studio',
    returnTo: '/onboarding?plan=studio_v2',
  },
] as const;

export const V2_PRICING_TIERS = PRICING_TIERS;
export const PRICING_INCLUDED = PRICING_TIERS[2].features;

export const TOOL_CREDIT_PACKS = [
  {
    amount: '$10',
    label: 'Starter pack',
    detail: 'Prepaid credits for SERP checks, keyword demand, and Domain Rating lookups.',
  },
  {
    amount: '$25',
    label: 'Growth pack',
    detail: 'Balanced pack for recurring multi-product search and AI visibility audits.',
  },
  {
    amount: '$100',
    label: 'Studio pack',
    detail: 'High-volume prepaid balance across Cloud and Self-Hosted Docker instances.',
  },
] as const;

export type ComparisonRowValue = boolean | string;

export type ComparisonGroup = {
  category: string;
  rows: readonly {
    label: string;
    selfHosted: ComparisonRowValue;
    free: ComparisonRowValue;
    starter: ComparisonRowValue;
    growth: ComparisonRowValue;
    studio: ComparisonRowValue;
  }[];
};

export const PRICING_COMPARISON_GROUPS: readonly ComparisonGroup[] = [
  {
    category: 'Control Plane & Scale',
    rows: [
      {
        label: 'Active products included',
        selfHosted: 'Unlimited',
        free: '1',
        starter: 'Up to 3',
        growth: 'Up to 10',
        studio: 'Up to 30',
      },
      {
        label: 'Team members & RBAC',
        selfHosted: 'Unlimited',
        free: '1 member',
        starter: 'Up to 3 members',
        growth: 'Multi-member RBAC',
        studio: 'Full team RBAC',
      },
      {
        label: 'Monthly tracked events',
        selfHosted: 'Unlimited',
        free: '25k / mo',
        starter: 'High limits',
        growth: 'Higher limits',
        studio: 'Highest limits',
      },
      {
        label: 'Bundled monthly Tool Credits',
        selfHosted: 'BYOK / Prepaid',
        free: false,
        starter: '$5 / mo',
        growth: '$15 / mo',
        studio: '$35 / mo',
      },
    ],
  },
  {
    category: 'Signals, Revenue & Support',
    rows: [
      {
        label: 'Analytics, GSC, Bing, Yandex & AI Search',
        selfHosted: true,
        free: true,
        starter: true,
        growth: true,
        studio: true,
      },
      {
        label: 'Server-verified Stripe revenue attribution',
        selfHosted: true,
        free: true,
        starter: true,
        growth: true,
        studio: true,
      },
      {
        label: 'Unified Email + Telegram Support Inbox',
        selfHosted: true,
        free: 'Draft-only',
        starter: 'Full + @arcops.cc',
        growth: 'Full + custom domains',
        studio: 'Full + custom domains',
      },
      {
        label: 'Custom domain mailbox',
        selfHosted: true,
        free: false,
        starter: true,
        growth: true,
        studio: true,
      },
    ],
  },
  {
    category: 'AI Agents & Security',
    rows: [
      {
        label: 'MCP connector (Claude, ChatGPT, Codex, Antigravity, Cursor)',
        selfHosted: true,
        free: 'Read + draft',
        starter: true,
        growth: true,
        studio: true,
      },
      {
        label: 'arcops daemon local support runtime',
        selfHosted: true,
        free: false,
        starter: true,
        growth: true,
        studio: true,
      },
      {
        label: 'Per-product agent key isolation (read < write < send)',
        selfHosted: true,
        free: false,
        starter: false,
        growth: true,
        studio: true,
      },
      {
        label: '1-tap human approval & PII guardrails',
        selfHosted: true,
        free: true,
        starter: true,
        growth: true,
        studio: true,
      },
      {
        label: 'Deployment & license',
        selfHosted: 'Self-hosted (AGPL-3.0)',
        free: 'Managed Cloud',
        starter: 'Managed Cloud',
        growth: 'Managed Cloud',
        studio: 'Managed Cloud',
      },
    ],
  },
] as const;

export const V2_COMPARISON_GROUPS = PRICING_COMPARISON_GROUPS;

export const PRICING_QUESTIONS = [
  {
    question: 'Can I self-host Arcops for free?',
    answer:
      'Yes. Arcops is full-feature open source under AGPL-3.0 with zero ee/ gating or paywalled RBAC. Run unlimited products and team members on your own Docker and PostgreSQL 17 stack for $0, with BYOK integrations or optional Managed Tool Credits.',
  },
  {
    question: 'What is included in Cloud Free ($0/mo)?',
    answer:
      'Cloud Free is the permanent plugin-store entry tier for Claude, ChatGPT, Codex, Antigravity, and Cursor. It includes 1 product, 1 member, 25k events/mo, Analytics + Multi-Engine Search + Stripe revenue attribution, full Read MCP/CLI, and a draft-only Support Inbox (outbound sending is disabled to prevent spam).',
  },
  {
    question: 'How do Starter ($19), Growth ($49), and Studio ($99) compare?',
    answer:
      'Starter ($19/mo, $15/mo billed annually) covers up to 3 products, full Unified Email + Telegram Inbox (custom domain + managed @arcops.cc), arcops daemon, and $5/mo Tool Credits. Growth ($49/mo, $39/mo annual) scales to 10 products with multi-member RBAC, per-product agent key isolation, and $15/mo Tool Credits. Studio ($99/mo, $79/mo annual) scales to 30 products with full team RBAC, highest limits, and $35/mo Tool Credits.',
  },
  {
    question: 'How do Managed Tool Credits work?',
    answer:
      'Paid Cloud plans include monthly Tool Credits ($5 on Starter, $15 on Growth, $35 on Studio). Both Cloud and Self-Hosted users can also add prepaid $10, $25, or $100 packs to query DataForSEO, Ahrefs, and AI Search data without separate third-party subscriptions.',
  },
  {
    question: 'Does Arcops ever send customer replies without approval?',
    answer:
      'No. Cloud Free is draft-only by design. On paid Cloud plans and Self-Hosted instances, your agent or arcops daemon prepares drafts behind PII and scope checks and waits for 1-tap human approval before sending.',
  },
  {
    question: 'Can I switch plans or cancel anytime?',
    answer:
      'Yes. Upgrade, downgrade, or cancel anytime with one click in the Stripe Customer Portal. Cancellation takes effect at the end of your current billing period.',
  },
] as const;

export const V2_PRICING_QUESTIONS = PRICING_QUESTIONS;

export function SelfHostCallout() {
  return (
    <aside className="mkt-selfhost-callout" aria-label="Self-Hosted Open Source Edition">
      <div className="mkt-selfhost-copy">
        <div className="mkt-selfhost-heading">
          <strong>Self-Hosted (AGPL-3.0)</strong>
          <span>$0 forever · Unlimited products &amp; team members</span>
        </div>
        <p>
          Full features with zero <code>ee/</code> gating on your own Docker + PostgreSQL 17 stack.
          Bring your own keys, or add optional Managed Tool Credits ($10 / $25 / $100).
        </p>
      </div>
      <div className="mkt-selfhost-actions">
        <code>docker compose up -d</code>
        <a
          className="mkt-selfhost-link"
          href="https://github.com/arcolabs/arcops"
          target="_blank"
          rel="noreferrer"
        >
          Deploy from GitHub
        </a>
      </div>
    </aside>
  );
}

const LOGIN_SEARCH = {
  email: undefined,
  invite: undefined,
  orgInvite: undefined,
  inviteOnly: undefined,
} as const;

export function PricingOfferCard({
  interval: controlledInterval,
  onIntervalChange,
}: {
  interval?: PricingBillingInterval;
  onIntervalChange?: (interval: PricingBillingInterval) => void;
} = {}) {
  const [uncontrolledInterval, setUncontrolledInterval] = useState<PricingBillingInterval>('month');
  const activeInterval = controlledInterval ?? uncontrolledInterval;
  const setInterval = (next: PricingBillingInterval) => {
    if (controlledInterval === undefined) {
      setUncontrolledInterval(next);
    }
    onIntervalChange?.(next);
  };
  const isAnnual = activeInterval === 'year';

  return (
    <>
      <div className="mkt-plan-billing" role="group" aria-label="Billing interval">
        <button
          type="button"
          data-active={!isAnnual ? 'true' : undefined}
          aria-pressed={!isAnnual}
          onClick={() => setInterval('month')}
        >
          Monthly
        </button>
        <button
          type="button"
          data-active={isAnnual ? 'true' : undefined}
          aria-pressed={isAnnual}
          onClick={() => setInterval('year')}
        >
          Annual (Save 20%)
        </button>
      </div>

      <div className="mkt-plan-compare mkt-plan-compare-4">
        {PRICING_TIERS.map((tier) => {
          const displayPrice = isAnnual && tier.annualPrice ? tier.annualPrice : tier.price;
          const displaySubtext =
            isAnnual && tier.annualTotalSubtext
              ? tier.annualTotalSubtext
              : tier.annualNote
                ? `${tier.billingSubtext} · ${tier.annualNote}`
                : tier.billingSubtext;
          const tierReturnTo =
            isAnnual && tier.id !== 'cloud_free' ? `${tier.returnTo}&interval=year` : tier.returnTo;

          return (
            <article
              key={tier.id}
              className={`mkt-plan-card${tier.featured ? ' is-featured' : ''}`}
            >
              <header className="mkt-plan-card-band">
                <div className="mkt-plan-card-title">
                  <h3>{tier.name}</h3>
                  {tier.badge && <span className="mkt-plan-card-popular">{tier.badge}</span>}
                </div>
                <p>{tier.description}</p>
              </header>
              <div className="mkt-plan-card-body">
                <div className="mkt-plan-card-price-stack">
                  <div className="mkt-plan-card-price">
                    <strong>{displayPrice}</strong>
                    <span>{tier.period}</span>
                  </div>
                  <div className="mkt-plan-card-billing">{displaySubtext}</div>
                </div>

                <div className="mkt-plan-card-lead">{tier.leadIn}</div>

                <ul className="mkt-plan-card-list">
                  {tier.features.map((feature) => (
                    <li key={feature}>
                      <CheckIcon aria-hidden="true" />
                      {feature}
                    </li>
                  ))}
                </ul>
                <Link
                  className="mkt-plan-card-cta"
                  search={{
                    ...LOGIN_SEARCH,
                    returnTo: tierReturnTo,
                  }}
                  to="/login"
                >
                  {tier.ctaLabel}
                </Link>
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}

export const PricingOfferCardV2 = PricingOfferCard;

export function ManagedToolCreditsSection({ compact = false }: { compact?: boolean }) {
  if (compact) {
    return (
      <aside className="mkt-credits-strip" aria-label="Prepaid Managed Tool Credits">
        <div className="mkt-credits-strip-copy">
          <strong>Managed Tool Credits</strong>
          <span>
            Prepaid packs for DataForSEO, Ahrefs, and AI Search data across Cloud and Self-Hosted.
          </span>
        </div>
        <div className="mkt-credits-strip-packs">
          {TOOL_CREDIT_PACKS.map((pack) => (
            <span className="mkt-credits-pack-pill" key={pack.amount}>
              {pack.amount}
            </span>
          ))}
          <Link className="mkt-credits-strip-link" to="/pricing" hash="tool-credits">
            Details
          </Link>
        </div>
      </aside>
    );
  }

  return (
    <section className="mkt-v2-topups" id="tool-credits" aria-labelledby="mkt-tool-credits-heading">
      <header className="mkt-v2-topups-head">
        <div>
          <h2 id="mkt-tool-credits-heading">Managed Tool Credits</h2>
          <p>
            One-time prepaid packs for DataForSEO, Ahrefs, and AI Search intelligence. Included
            monthly on paid Cloud plans, or usable on Self-Hosted instances via{' '}
            <code>ARCOPS_TOOL_KEY</code>.
          </p>
        </div>
        <code className="mkt-v2-topups-env">ARCOPS_TOOL_KEY=arcops_live_...</code>
      </header>
      <div className="mkt-v2-topup-grid">
        {TOOL_CREDIT_PACKS.map((pack) => (
          <article className="mkt-v2-topup-card" key={pack.amount}>
            <div className="mkt-v2-topup-price">
              <strong>{pack.amount}</strong>
              <span>{pack.label}</span>
            </div>
            <p>{pack.detail}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function renderCellValue(value: ComparisonRowValue) {
  if (value === true) {
    return (
      <span className="mkt-compare-check" aria-label="Included">
        <CheckIcon weight="bold" aria-hidden="true" />
      </span>
    );
  }
  if (value === false) {
    return (
      <span className="mkt-compare-dash" aria-label="Not included">
        <MinusIcon aria-hidden="true" />
      </span>
    );
  }
  return <span className="mkt-compare-text">{value}</span>;
}

export function PricingComparisonTable({
  interval = 'month',
}: {
  interval?: PricingBillingInterval;
} = {}) {
  const isAnnual = interval === 'year';
  return (
    <div className="mkt-compare-wrap">
      <header className="mkt-compare-head">
        <h2>Compare editions</h2>
      </header>

      <div className="mkt-compare-scroll">
        <table className="mkt-compare-table">
          <thead>
            <tr>
              <th scope="col" className="is-feature-col">
                <span className="visually-hidden">Feature</span>
              </th>
              <th scope="col">
                <div className="mkt-compare-col-head">
                  <strong>Self-Hosted</strong>
                  <span>$0 forever</span>
                </div>
              </th>
              <th scope="col">
                <div className="mkt-compare-col-head">
                  <strong>Cloud Free</strong>
                  <span>$0 / month</span>
                </div>
              </th>
              <th scope="col">
                <div className="mkt-compare-col-head">
                  <strong>Starter</strong>
                  <span>{isAnnual ? '$15 / month' : '$19 / month'}</span>
                </div>
              </th>
              <th scope="col" className="is-featured-col">
                <div className="mkt-compare-col-head">
                  <strong>Growth</strong>
                  <span>{isAnnual ? '$39 / month' : '$49 / month'}</span>
                </div>
              </th>
              <th scope="col">
                <div className="mkt-compare-col-head">
                  <strong>Studio</strong>
                  <span>{isAnnual ? '$79 / month' : '$99 / month'}</span>
                </div>
              </th>
            </tr>
          </thead>
          <tbody>
            {PRICING_COMPARISON_GROUPS.flatMap((group) => [
              <tr key={`cat-${group.category}`} className="mkt-compare-category-row">
                <th colSpan={6} scope="colgroup">
                  {group.category}
                </th>
              </tr>,
              ...group.rows.map((row) => (
                <tr key={`${group.category}-${row.label}`} className="mkt-compare-item-row">
                  <th scope="row" className="is-feature-col">
                    {row.label}
                  </th>
                  <td>{renderCellValue(row.selfHosted)}</td>
                  <td>{renderCellValue(row.free)}</td>
                  <td>{renderCellValue(row.starter)}</td>
                  <td className="is-featured-col">{renderCellValue(row.growth)}</td>
                  <td>{renderCellValue(row.studio)}</td>
                </tr>
              )),
            ])}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export const PricingComparisonTableV2 = PricingComparisonTable;
