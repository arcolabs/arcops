import type { ReactNode } from 'react';

import { EmployeeLifecycleDemo } from './employee-lifecycle-demo';
import { FaqSection } from './faq-section';
import { FragmentationSection } from './fragmentation-section';
import { OperationsSection } from './operations-section';
import { PricingSection } from './pricing-section';

function Rail({ children, className = '' }: { children?: ReactNode; className?: string }) {
  return <div className={`aside-clone-rail ${className}`}>{children}</div>;
}

export function AsideReferenceSections() {
  return (
    <div className="aside-clone" aria-label="Arcops homepage sections">
      <section className="aside-clone-section">
        <div className="aside-clone-shell">
          <Rail className="aside-clone-intro">
            <div className="aside-clone-intro-copy">
              <p>
                <strong>
                  Your coding agents read 100% of your Git repo, and 0% of your live business.
                </strong>{' '}
                Traffic sits in analytics, rankings in four webmaster consoles, revenue in Stripe,
                and customers in Email and Telegram. Arcops bridges live production reality to your
                agents behind per-product keys and 1-tap approval.
              </p>
            </div>
          </Rail>
        </div>
      </section>

      <section className="aside-clone-section" id="how-it-works">
        <div className="aside-clone-shell">
          <Rail className="aside-clone-lifecycle-rail">
            <EmployeeLifecycleDemo />
          </Rail>
        </div>
      </section>

      <OperationsSection />

      <FragmentationSection />

      <PricingSection />
      <FaqSection />
    </div>
  );
}
