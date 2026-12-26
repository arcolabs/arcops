import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { CheckIcon, XIcon } from '@phosphor-icons/react';
import type { CSSProperties } from 'react';
import './platform-subscription-dialog.css';

const trialButtonPixelDelays = Array.from({ length: 9 }, (_, index) => {
  const row = Math.floor(index / 3);
  const column = index % 3;
  return (column + Math.abs(row - 1)) * 90;
});

const typicalSeoToolStack = [
  {
    name: 'Ahrefs or Semrush',
    price: '$129-$199/mo',
    logoUrls: [
      'https://static.ahrefs.com/favicon-48x48.png?v=2',
      'https://www.semrush.com/favicon.ico',
    ],
  },
  {
    name: 'Surfer Standard',
    price: '$99/mo',
    logoUrls: [
      'https://marketing-assets.surferseo.art/wf-cdn/62666115cfab458794bd512f/65eafaead35ce9113800c953_favicon-32.ico',
    ],
  },
  {
    name: 'Screaming Frog',
    price: '~$23/mo',
    logoUrls: [
      'https://www.screamingfrog.co.uk/wp-content/themes/screamingfrog/public/images/apple-touch-icon-144x144.png',
    ],
  },
] as const;

function TrialButtonLabel({ children }: { children: string }) {
  return (
    <span className="arcops-trial-button-content">
      <span aria-hidden className="arcops-trial-button-grid">
        {trialButtonPixelDelays.map((delay, index) => (
          <span
            key={index}
            className="arcops-trial-button-pixel"
            style={{ '--arcops-trial-pixel-delay': `${delay}ms` } as CSSProperties}
          />
        ))}
      </span>
      <span className="arcops-trial-button-label">{children}</span>
    </span>
  );
}

export function PlatformSubscriptionDialog({
  open,
  pending,
  error,
  trialAvailable,
  trialDays,
  monthlyPriceDollars = 99,
  onOpenChange,
  onSubscribe,
}: {
  open: boolean;
  pending: boolean;
  error?: string | null;
  trialAvailable: boolean;
  trialDays: 30;
  monthlyPriceDollars?: number;
  onOpenChange: (open: boolean) => void;
  onSubscribe: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => !pending && onOpenChange(nextOpen)}>
      <Dialog className="arcops-subscription-dialog" size="base">
        <header className="arcops-subscription-dialog-header">
          <span>Arcops Growth</span>
          <Dialog.Close
            render={
              <Button
                type="button"
                variant="ghost"
                shape="square"
                size="sm"
                icon={XIcon}
                aria-label="Close subscription dialog"
                disabled={pending}
              />
            }
          />
        </header>

        <PlatformSubscriptionOffer
          pending={pending}
          error={error}
          trialAvailable={trialAvailable}
          trialDays={trialDays}
          monthlyPriceDollars={monthlyPriceDollars}
          onSubscribe={onSubscribe}
        />

        <footer className="arcops-subscription-dialog-actions">
          <Dialog.Close
            render={
              <Button type="button" variant="ghost" disabled={pending}>
                Not now
              </Button>
            }
          />
        </footer>
      </Dialog>
    </Dialog.Root>
  );
}

export function PlatformSubscriptionOffer({
  pending,
  error,
  trialAvailable,
  trialDays,
  monthlyPriceDollars = 99,
  onSubscribe,
}: {
  pending: boolean;
  error?: string | null;
  trialAvailable: boolean;
  trialDays: 30;
  monthlyPriceDollars?: number;
  onSubscribe: () => void;
}) {
  return (
    <section
      className="arcops-subscription-offer"
      aria-labelledby="arcops-subscription-offer-title"
    >
      <div className="arcops-subscription-dialog-intro">
        <h2 id="arcops-subscription-offer-title" className="arcops-subscription-dialog-title">
          Hire your SEO Employee
        </h2>
        <p className="arcops-subscription-dialog-description">
          {trialAvailable
            ? `Compare the cost, then ship your first 3 deliverables free (up to ${trialDays} days).`
            : 'Your Employee has already found what to improve next. Subscribe to let it start and keep working every day.'}
        </p>
      </div>

      <div className="arcops-subscription-comparison">
        <article className="arcops-subscription-card arcops-subscription-card-primary">
          <header className="arcops-subscription-card-band">
            <span>Arcops Growth</span>
            <h3>Your SEO Employee</h3>
            <p>Works every day on one website.</p>
          </header>

          <div className="arcops-subscription-card-body">
            <div
              className="arcops-subscription-price"
              aria-label={
                trialAvailable
                  ? `First 3 deliverables free (up to ${trialDays} days), then $${monthlyPriceDollars} per month`
                  : `$${monthlyPriceDollars} per month for one website`
              }
            >
              <strong>{trialAvailable ? '$0' : `$${monthlyPriceDollars}`}</strong>
              <span>
                {trialAvailable ? 'first 3 deliverables' : 'per month'}
                <br />
                {trialAvailable ? `then $${monthlyPriceDollars} / month` : 'one website'}
              </span>
            </div>

            <ul className="arcops-subscription-benefits">
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>One website</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>Finds and prioritizes search opportunities</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>One focused Build or Improve job every day</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>Review every change before production</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>Verified releases, Undo, and Search Console learning</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>Support included</strong>
              </li>
            </ul>

            <Button
              className="arcops-subscription-card-action"
              type="button"
              variant="primary"
              loading={pending}
              disabled={pending}
              onClick={onSubscribe}
            >
              <TrialButtonLabel>
                {trialAvailable
                  ? 'Start free trial'
                  : `Subscribe for $${monthlyPriceDollars}/month`}
              </TrialButtonLabel>
            </Button>
          </div>
        </article>

        <article className="arcops-subscription-card arcops-subscription-card-human">
          <header className="arcops-subscription-card-band">
            <span>Traditional hire</span>
            <h3>Full-time SEO specialist</h3>
            <p>Recruit, onboard, and manage an employee.</p>
          </header>

          <div className="arcops-subscription-card-body">
            <div
              className="arcops-subscription-price arcops-subscription-price-human"
              aria-label="About $8,000 per month in estimated United States employer cost"
            >
              <strong>
                <s>~$8,000</s>
              </strong>
              <span>
                per month
                <br />
                estimated employer cost
              </span>
            </div>

            <ul className="arcops-subscription-benefits arcops-subscription-benefits-human">
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>~$67,388 average base salary</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>Benefits add about 43%</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>SEO tools and recruiting cost extra</strong>
              </li>
              <li>
                <CheckIcon aria-hidden weight="bold" />
                <strong>Capacity depends on employee availability</strong>
              </li>
            </ul>

            <section
              className="arcops-subscription-tool-stack"
              aria-labelledby="arcops-seo-tool-stack-title"
            >
              <header>
                <h4 id="arcops-seo-tool-stack-title">Typical SEO tool stack</h4>
                <strong>~$251-$321/mo</strong>
              </header>
              <ul>
                {typicalSeoToolStack.map((tool) => (
                  <li key={tool.name}>
                    <span className="arcops-subscription-tool-logos" aria-hidden>
                      {tool.logoUrls.map((logoUrl) => (
                        <img
                          key={logoUrl}
                          src={logoUrl}
                          alt=""
                          width="24"
                          height="24"
                          loading="lazy"
                          referrerPolicy="no-referrer"
                        />
                      ))}
                    </span>
                    <span>{tool.name}</span>
                    <strong>{tool.price}</strong>
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </article>
      </div>

      {error && (
        <p className="arcops-subscription-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
