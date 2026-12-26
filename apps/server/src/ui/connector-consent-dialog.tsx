// The standard connector consent dialog: every provider authorization (GitHub,
// GSC, Bing, ...) gets the same pre-frame at the point of need — why now, what
// is accessed, the boundary promise, reversibility, and one continue action.
// Copy rules: every claim must be verifiable against the connector's real
// execution boundary; content scales with risk tier, the container does not.

import { Dialog } from '@cloudflare/kumo/components/dialog';
import { Button } from '@cloudflare/kumo/components/button';
import { ArrowRightIcon, CheckIcon, XIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

import './connector-consent-dialog.css';

export type ConnectorConsentContent = {
  provider: string;
  title: string;
  intent: string;
  steps?: string[];
  access: string[];
  boundaries: string[];
  footnote: string;
  continueLabel: string;
};

// GitHub App authorization is scoped to selected repositories; contents are
// accessed read-only for context sync and branch/PR creation requires explicit
// operator approval.
export function githubConsentContent(intent: string): ConnectorConsentContent {
  return {
    provider: 'GitHub',
    title: 'Connect your GitHub repository',
    intent,
    access: [
      'Read the source files you map to your pages',
      'Create a branch and open pull requests',
    ],
    boundaries: ['Never commits to your default branch', 'Publishes only when you approve'],
    footnote:
      'Install the app where your website’s repository lives (personal account or an organization). You can revoke access anytime in your GitHub settings.',
    continueLabel: 'Continue to GitHub',
  };
}

// GSC is read-only (webmasters.readonly + userinfo.email, verified in
// apps/server/src/lib/gsc.ts): the lightest consent tier.
export function gscConsentContent(intent: string): ConnectorConsentContent {
  return {
    provider: 'Google',
    title: 'Connect Google Search Console',
    intent,
    access: [
      'Read your Search Console queries, pages, clicks, and impressions',
      'Read your Google account email so the connection has an owner',
    ],
    boundaries: [
      'Read-only — nothing in Search Console can be changed',
      'Disconnect anytime from Workspace settings',
    ],
    footnote:
      'Google will ask you to choose an account and approve the read-only scope. You return here automatically after approving.',
    continueLabel: 'Continue to Google',
  };
}

export function ConnectorConsentDialog({
  open,
  pending = false,
  icon,
  content,
  onOpenChange,
  onContinue,
}: {
  open: boolean;
  pending?: boolean;
  icon?: ReactNode;
  content: ConnectorConsentContent;
  onOpenChange: (open: boolean) => void;
  onContinue: () => void;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(nextOpen) => !pending && onOpenChange(nextOpen)}>
      <Dialog className="arcops-consent-dialog" size="base">
        <header className="arcops-consent-dialog-header">
          <span className="arcops-consent-provider">
            {icon}
            {content.provider}
          </span>
          <Dialog.Close
            render={
              <Button
                type="button"
                variant="ghost"
                shape="square"
                size="sm"
                icon={XIcon}
                aria-label={`Close ${content.provider} consent dialog`}
                disabled={pending}
              />
            }
          />
        </header>

        <div className="arcops-consent-dialog-body">
          <h2>{content.title}</h2>
          <p className="arcops-consent-intent">{content.intent}</p>
          {content.steps && (
            <ol className="arcops-consent-steps" aria-label={`What you do on ${content.provider}`}>
              {content.steps.map((item, index) => (
                <li key={item}>
                  <span className="arcops-consent-step-number" aria-hidden="true">
                    {index + 1}
                  </span>
                  <span>{item}</span>
                </li>
              ))}
            </ol>
          )}
          <ul
            className="arcops-consent-list"
            aria-label={`What Arcops does with ${content.provider}`}
          >
            {content.access.map((item) => (
              <li key={item}>
                <span className="arcops-consent-marker" aria-hidden="true">
                  <ArrowRightIcon size={11} weight="bold" />
                </span>
                <span>{item}</span>
              </li>
            ))}
          </ul>
          <ul
            className="arcops-consent-list is-boundary"
            aria-label={`${content.provider} boundaries`}
          >
            {content.boundaries.map((item) => (
              <li key={item}>
                <span className="arcops-consent-marker" aria-hidden="true">
                  <CheckIcon size={11} weight="bold" />
                </span>
                <span>{item}</span>
              </li>
            ))}
          </ul>
          <p className="arcops-consent-footnote">{content.footnote}</p>
        </div>

        <footer className="arcops-consent-dialog-actions">
          <Button type="button" variant="primary" onClick={onContinue} disabled={pending}>
            {pending ? 'Connecting…' : content.continueLabel}
          </Button>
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
