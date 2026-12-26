import { createFileRoute, Link } from '@tanstack/react-router';
import { useState } from 'react';

import { brand } from '@/ui/brand';
import { ClosingSection } from '@/ui/marketing/closing-section';
import { MarketingHeader } from '@/ui/marketing/header';
import {
  ManagedToolCreditsSection,
  PRICING_QUESTIONS,
  PricingComparisonTable,
  PricingOfferCard,
  SelfHostCallout,
  type PricingBillingInterval,
} from '@/ui/marketing/pricing-offer';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';

const title = 'Pricing';
const description =
  'Self-host free forever under AGPL-3.0, or run Arcops Cloud starting at $0 Free, $19 Starter, $49 Growth, and $99 Studio.';

export const Route = createFileRoute('/pricing')({
  head: () => ({
    meta: [
      { title: `${title} | ${brand.name}` },
      { name: 'description', content: description },
      { property: 'og:title', content: `${title} | ${brand.name}` },
      { property: 'og:description', content: description },
      { property: 'og:url', content: `${brand.url}/pricing` },
      { property: 'og:image', content: brand.ogImage },
      { name: 'twitter:card', content: 'summary_large_image' },
      { name: 'twitter:title', content: `${title} | ${brand.name}` },
      { name: 'twitter:description', content: description },
      { name: 'twitter:image', content: brand.ogImage },
    ],
    links: [{ rel: 'canonical', href: `${brand.url}/pricing` }],
  }),
  component: PricingPage,
});

function PricingPage() {
  const [interval, setInterval] = useState<PricingBillingInterval>('month');

  return (
    <div className="mkt-page">
      <MarketingHeader />
      <main className="aside-clone">
        <section className="aside-clone-section mkt-plan-hero" aria-labelledby="plan-hero-title">
          <div className="aside-clone-shell">
            <div className="aside-clone-rail mkt-plan-hero-rail">
              <header className="mkt-plan-hero-head">
                <h1 id="plan-hero-title">Self-host free forever. Or start free on Arcops Cloud.</h1>
                <p>
                  Full-feature AGPL-3.0 open source with zero gated enterprise tiers. Start free
                  from any AI agent plugin store, then scale up with bundled Tool Credits.
                </p>
              </header>
            </div>
          </div>
        </section>

        <section className="aside-clone-section mkt-pricing" aria-label="Arcops pricing">
          <div className="aside-clone-shell">
            <div className="aside-clone-rail mkt-pricing-rail mkt-pricing-page-rail">
              <SelfHostCallout />
              <PricingOfferCard interval={interval} onIntervalChange={setInterval} />
              <ManagedToolCreditsSection />
              <PricingComparisonTable interval={interval} />
            </div>
          </div>
        </section>

        <section
          className="aside-clone-section mkt-plan-questions-section"
          aria-labelledby="plan-questions-title"
        >
          <div className="aside-clone-shell">
            <div className="aside-clone-rail mkt-plan-questions-rail">
              <header className="mkt-plan-questions-head">
                <h2 id="plan-questions-title">Pricing, limits, and boundaries.</h2>
                <p>Who each tier is for, how Tool Credits work, and what stays open source.</p>
              </header>

              <div className="mkt-plan-questions">
                {PRICING_QUESTIONS.map(({ question, answer }) => (
                  <article className="mkt-plan-question" key={question}>
                    <h3>{question}</h3>
                    <p>{answer}</p>
                  </article>
                ))}
              </div>

              <p className="mkt-plan-legal">
                By creating an account, you agree to the{' '}
                <Link to="/terms-of-service">Terms of Service</Link> and acknowledge the{' '}
                <Link to="/privacy-policy">Privacy Policy</Link>. Questions about access or billing
                can be sent to <a href="mailto:support@arcops.cc">support@arcops.cc</a>.
              </p>
            </div>
          </div>
        </section>
      </main>
      <ClosingSection initiallyVisible />
    </div>
  );
}
