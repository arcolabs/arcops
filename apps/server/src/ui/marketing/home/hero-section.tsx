import { CheckIcon, CopyIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { copyToClipboard } from '@/lib/clipboard';
import { AiClientMark, AI_CLIENT_META, type AiClientId } from '@/ui/marketing/ai-client-marks';
import { GitHubMark } from '@/ui/marketing/github-mark';
import { MarketingCtaLink } from '@/ui/marketing/marketing-cta-link';

import { ProductStage } from './product-stage';

const SKILLS_INSTALL_CMD = 'npx skills add arcolabs/arcops';
const HERO_CLIENTS: readonly AiClientId[] = ['claude', 'chatgpt', 'codex', 'antigravity', 'cursor'];

export function HeroSection() {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    if (!(await copyToClipboard(SKILLS_INSTALL_CMD))) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="mkt-hero-region">
      <div className="mkt-hero-sky">
        <div className="mkt-hero-cloud mkt-hero-cloud-left" aria-hidden="true" />
        <div className="mkt-hero-cloud mkt-hero-cloud-right" aria-hidden="true" />
        <section className="mkt-hero">
          <h1 className="mkt-anim">Open-source product ops control plane for AI agents.</h1>
          <p className="mkt-hero-support mkt-anim mkt-anim-2">
            Connect your traffic, search, Stripe revenue, and customer support once. Give Claude,
            ChatGPT, Codex, Antigravity, and Cursor scoped access behind 1-tap human approval.
          </p>
          <div className="mkt-hero-actions mkt-anim mkt-anim-3">
            <MarketingCtaLink
              className="mkt-btn mkt-btn-hero"
              loggedOutLabel="Start free on Cloud"
            />
            <a
              className="mkt-btn mkt-btn-hero-secondary"
              href="https://github.com/arcolabs/arcops"
              target="_blank"
              rel="noreferrer"
            >
              <GitHubMark size={16} />
              Self-host on GitHub
            </a>
          </div>
          <div
            className="mkt-hero-store-strip mkt-anim mkt-anim-3"
            aria-label="Supported AI agent ecosystems"
          >
            <span>Works with</span>
            {HERO_CLIENTS.map((id) => (
              <span className="mkt-hero-client-chip" key={id}>
                <AiClientMark id={id} size={14} />
                <strong>{AI_CLIENT_META[id].label}</strong>
              </span>
            ))}
            <button
              type="button"
              className={`mkt-hero-copy-pill${copied ? ' is-copied' : ''}`}
              onClick={() => void handleCopy()}
              aria-label={`Copy command: ${SKILLS_INSTALL_CMD}`}
            >
              <code>{SKILLS_INSTALL_CMD}</code>
              <span className="mkt-hero-copy-state" aria-live="polite">
                {copied ? (
                  <>
                    <CheckIcon size={13} weight="bold" aria-hidden="true" />
                    Copied
                  </>
                ) : (
                  <CopyIcon size={13} aria-hidden="true" />
                )}
              </span>
            </button>
          </div>
        </section>
        <section id="product" className="mkt-stage-wrap">
          <ProductStage />
        </section>
      </div>
    </div>
  );
}
