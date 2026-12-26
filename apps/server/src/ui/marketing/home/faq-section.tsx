import { CaretDownIcon } from '@phosphor-icons/react';
import { useState } from 'react';

const FAQ_ITEMS = [
  {
    question: 'What is Arcops?',
    answer:
      'Arcops is an open-source product ops control plane (AGPL-3.0 server + MIT CLI and skills) built for AI agents. It unifies traffic, multi-engine search (GSC, Bing, Yandex, AI Search), server-verified Stripe revenue, and Email + Telegram customer support behind scoped per-product keys (read < write < send) and 1-tap human approval.',
  },
  {
    question: 'Which AI agents and plugin stores work with Arcops?',
    answer:
      'Arcops connects natively to Claude, ChatGPT, Codex, Antigravity, and Cursor through its OAuth 2.1 Remote MCP connector (/api/mcp/connector), plus any local agent via @arcolab/arcops CLI and npx skills add arcolabs/arcops.',
  },
  {
    question: 'Can I self-host Arcops for free?',
    answer:
      'Yes. Arcops is full-feature open source under AGPL-3.0 with zero gated enterprise folders or paywalled RBAC. Run unlimited products and team members for $0 using docker compose up -d and PostgreSQL 17, with BYOK integrations or optional Managed Tool Credits.',
  },
  {
    question: 'Why choose Arcops Cloud over self-hosting?',
    answer:
      'Arcops Cloud (arcops.cc) starts at $0/mo (1 product, 1 member, 25k events/mo, full read MCP/CLI, and draft-only Support Inbox) with pre-approved OAuth apps, managed PostgreSQL 17 backups, and turnkey email/Telegram relays. Upgrade to Starter ($19), Growth ($49), or Studio ($99) for outbound Support Inbox, arcops daemon, multi-product isolation, and bundled Tool Credits.',
  },
  {
    question: 'Does Arcops ever send customer replies without approval?',
    answer:
      'No. Cloud Free is draft-only by design. On paid Cloud plans and Self-Hosted instances, your agent or arcops daemon drafts replies with Stripe and traffic context attached, passes deterministic PII and scope checks, and waits in the Action Queue until a human approves what goes out.',
  },
  {
    question: 'How do I get started?',
    answer:
      'Enter your product domain above to launch a free Arcops Cloud workspace in under two minutes, install the plugin in Claude, ChatGPT, Codex, Antigravity, or Cursor, or run docker compose up -d from arcolabs/arcops on GitHub.',
  },
] as const;

export function FaqSection() {
  const [openIndex, setOpenIndex] = useState<number | null>(0);

  return (
    <section className="aside-clone-section mkt-faq" aria-labelledby="mkt-faq-title">
      <div className="aside-clone-shell">
        <div className="aside-clone-rail mkt-faq-rail">
          <header className="mkt-faq-head">
            <h2 id="mkt-faq-title">Questions, answered.</h2>
          </header>

          <div className="mkt-faq-list">
            {FAQ_ITEMS.map((item, index) => {
              const isOpen = openIndex === index;
              const answerId = `mkt-faq-answer-${index}`;

              return (
                <article
                  className={isOpen ? 'mkt-faq-item is-open' : 'mkt-faq-item'}
                  key={item.question}
                >
                  <h3>
                    <button
                      type="button"
                      aria-expanded={isOpen}
                      aria-controls={answerId}
                      onClick={() => setOpenIndex(isOpen ? null : index)}
                    >
                      <span>{item.question}</span>
                      <CaretDownIcon aria-hidden="true" />
                    </button>
                  </h3>
                  <div className="mkt-faq-answer" id={answerId} hidden={!isOpen}>
                    <p>{item.answer}</p>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
}
