const productContexts = [
  {
    product: 'ClipForge',
    agentScope: 'arcops daemon (draft only) · Creator Support',
    channels: 'Support Inbox, GSC, Stripe webhooks',
    guardrail: 'PII redaction on; outbound replies require 1-tap human approval.',
  },
  {
    product: 'CronPulse',
    agentScope: 'Claude & Cursor (write) · Search & Authority',
    channels: 'Telegram Bot, Bing, Yandex, AI Search, GitHub',
    guardrail: 'Isolated key blocks access to ClipForge and RelayKit mail or billing secrets.',
  },
] as const;

export function FragmentationSection() {
  return (
    <section className="aside-clone-section mkt-memory" aria-labelledby="mkt-memory-title">
      <div className="aside-clone-shell">
        <div className="aside-clone-rail mkt-memory-rail">
          <header className="mkt-memory-copy">
            <h2 id="mkt-memory-title">Built for multi-product studios, isolated by default.</h2>
            <p>
              Run 1 to 30 products from one workspace with per-product agent keys, fact sheets, and
              team role boundaries.
            </p>
          </header>

          <figure
            className="mkt-memory-map"
            aria-label="Arcops isolates agent scope, connected channels, and guardrails per product across ClipForge and CronPulse"
          >
            <article className="mkt-memory-product">
              <header>
                <span className="mkt-memory-product-mark" aria-hidden="true">
                  @
                </span>
                <div>
                  <strong>{productContexts[0].product}</strong>
                  <span>Isolated product context</span>
                </div>
              </header>
              <dl>
                <div>
                  <dt>Agent scope</dt>
                  <dd>{productContexts[0].agentScope}</dd>
                </div>
                <div>
                  <dt>Connected channels</dt>
                  <dd>{productContexts[0].channels}</dd>
                </div>
                <div>
                  <dt>Guardrail</dt>
                  <dd>{productContexts[0].guardrail}</dd>
                </div>
              </dl>
            </article>

            <span className="mkt-memory-connector" aria-hidden="true" />

            <div className="mkt-memory-center">
              <span className="mkt-memory-center-avatar mkt-memory-center-logo">
                <img src="/arcops-icon.png" alt="" />
                <i aria-hidden="true" />
              </span>
              <strong>Arcops</strong>
              <span>CLI · MCP · AGPL-3.0</span>
            </div>

            <span className="mkt-memory-connector" aria-hidden="true" />

            <article className="mkt-memory-product">
              <header>
                <span className="mkt-memory-product-mark" aria-hidden="true">
                  @
                </span>
                <div>
                  <strong>{productContexts[1].product}</strong>
                  <span>Isolated product context</span>
                </div>
              </header>
              <dl>
                <div>
                  <dt>Agent scope</dt>
                  <dd>{productContexts[1].agentScope}</dd>
                </div>
                <div>
                  <dt>Connected channels</dt>
                  <dd>{productContexts[1].channels}</dd>
                </div>
                <div>
                  <dt>Guardrail</dt>
                  <dd>{productContexts[1].guardrail}</dd>
                </div>
              </dl>
            </article>
          </figure>
        </div>
      </div>
    </section>
  );
}
