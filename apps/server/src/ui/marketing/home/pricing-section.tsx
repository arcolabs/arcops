import {
  ManagedToolCreditsSection,
  PricingOfferCard,
  SelfHostCallout,
} from '@/ui/marketing/pricing-offer';

export function PricingSection() {
  return (
    <section className="aside-clone-section mkt-pricing" aria-labelledby="mkt-pricing-title">
      <div className="aside-clone-shell">
        <div className="aside-clone-rail mkt-pricing-rail">
          <header className="mkt-pricing-head">
            <h2 id="mkt-pricing-title">Self-host free forever. Or start free on Arcops Cloud.</h2>
            <p>
              Full-feature AGPL-3.0 open source with zero ee/ gating. Connect Claude, ChatGPT,
              Codex, Antigravity, or Cursor on Cloud Free ($0/mo), or upgrade as your product
              portfolio grows.
            </p>
          </header>

          <SelfHostCallout />
          <PricingOfferCard />
          <ManagedToolCreditsSection compact />
        </div>
      </div>
    </section>
  );
}
