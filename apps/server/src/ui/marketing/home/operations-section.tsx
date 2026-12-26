import { CheckIcon } from '@phosphor-icons/react';

const SEARCH_ENGINES = [
  {
    name: 'Google Search Console',
    metric: '11.2k clicks',
    delta: '+18%',
    icon: '/brand/providers/google-search-console.svg',
  },
  {
    name: 'Bing & Yandex Webmaster',
    metric: '3.1k clicks',
    delta: '+24%',
    icon: '/brand/providers/bing.svg',
  },
  {
    name: 'Ahrefs Authority & Links',
    metric: 'DR 38 · 153 RD',
    delta: '0 broken',
    icon: '/brand/providers/ahrefs.svg',
  },
] as const;

export function OperationsSection() {
  return (
    <section
      className="aside-clone-section mkt-operations"
      id="use-cases"
      aria-labelledby="mkt-operations-title"
    >
      <div className="aside-clone-shell">
        <div className="aside-clone-rail mkt-operations-rail">
          <header className="mkt-operations-head">
            <h2 id="mkt-operations-title">Four operational loops, one shared truth.</h2>
          </header>

          <div className="mkt-operations-grid">
            <article className="mkt-operation mkt-operation-mail">
              <div className="mkt-operation-stage mkt-operation-mail-stage">
                <div className="mkt-operation-mail-window">
                  <header className="mkt-operation-mail-toolbar">
                    <span className="mkt-operation-mail-search">Search Email &amp; Telegram…</span>
                    <span>3 threads · 2 drafts ready</span>
                  </header>
                  <div className="mkt-operation-mail-list">
                    <div className="mkt-operation-mail-row is-unread">
                      <strong>Riley Chen</strong>
                      <div>
                        <span className="mkt-operation-mail-subject">Email · VAT invoice</span>
                        <span className="mkt-operation-mail-snippet">
                          Customer 360: Illustrative Pro · arcops daemon draft ready
                        </span>
                      </div>
                      <span className="mkt-operation-mail-date">Draft ready</span>
                    </div>
                    <div className="mkt-operation-mail-row is-unread">
                      <strong>@kaito_edit</strong>
                      <div>
                        <span className="mkt-operation-mail-subject">Telegram · Batch export</span>
                        <span className="mkt-operation-mail-snippet">
                          CronPulse Workspace · PII guardrail verified · awaiting 1-tap send
                        </span>
                      </div>
                      <span className="mkt-operation-mail-date">Draft ready</span>
                    </div>
                    <div className="mkt-operation-mail-row">
                      <strong>Morgan Lee</strong>
                      <div>
                        <span className="mkt-operation-mail-subject">Email · Invoice copy</span>
                        <span className="mkt-operation-mail-snippet">
                          Approved and delivered via ClipForge Support Inbox
                        </span>
                      </div>
                      <span className="mkt-operation-mail-date">Sent</span>
                    </div>
                  </div>
                </div>
              </div>
              <div className="mkt-operation-copy">
                <h3>Unified Support Inbox</h3>
                <p>
                  Email and Telegram threads arrive with Customer 360 Stripe context and local{' '}
                  <code>arcops daemon</code> reply drafts ready for approval.
                </p>
              </div>
            </article>

            <article className="mkt-operation mkt-operation-social">
              <div className="mkt-operation-stage mkt-operation-signals-stage">
                <div className="mkt-operation-signals-window">
                  <header>
                    <strong>Search &amp; Authority Ledger</strong>
                    <span>4 engines synced</span>
                  </header>
                  <div className="mkt-operation-signals-list">
                    {SEARCH_ENGINES.map((item) => (
                      <div className="mkt-operation-signal-row" key={item.name}>
                        <span className="mkt-operation-provider">
                          <img src={item.icon} alt="" />
                        </span>
                        <div>
                          <strong>{item.name}</strong>
                          <span>{item.metric}</span>
                        </div>
                        <span className="mkt-operation-signal-badge">{item.delta}</span>
                      </div>
                    ))}
                  </div>
                  <footer>
                    <span>GA4 + GSC + Bing + Yandex + AI Search</span>
                    <span>Backlinks checked hourly</span>
                  </footer>
                </div>
              </div>
              <div className="mkt-operation-copy">
                <h3>Multi-Engine Search &amp; Authority</h3>
                <p>
                  Track Google Search Console, Bing, Yandex Webmaster, AI Search visibility, GA4,
                  Domain Rating, and broken backlink alerts across every product in one ledger.
                </p>
              </div>
            </article>

            <article className="mkt-operation mkt-operation-computer">
              <div className="mkt-operation-stage mkt-operation-revenue-stage">
                <div className="mkt-operation-revenue-window">
                  <header>
                    <span className="mkt-operation-provider">
                      <img src="/brand/providers/stripe.svg" alt="" />
                    </span>
                    <div>
                      <strong>Revenue Attribution</strong>
                      <span>t.js first-party + Stripe webhook</span>
                    </div>
                    <span className="mkt-operation-status">Verified</span>
                  </header>
                  <div className="mkt-operation-revenue-rows">
                    <div>
                      <span>Landing source</span>
                      <strong>/compare/ahrefs-alternatives</strong>
                    </div>
                    <div>
                      <span>Server identity</span>
                      <strong>cus_demo_84R · metadata.app = clipforge</strong>
                    </div>
                    <div>
                      <span>Attributed cash-in</span>
                      <strong>$1,170 net · Illustrative verified order</strong>
                    </div>
                  </div>
                  <footer>
                    <span>
                      <CheckIcon aria-hidden="true" /> Webhook ledger
                    </span>
                    <span>
                      <CheckIcon aria-hidden="true" /> API backfill
                    </span>
                  </footer>
                </div>
              </div>
              <div className="mkt-operation-copy">
                <h3>Server-Verified Revenue Attribution</h3>
                <p>
                  Pair first-party <code>t.js</code> sessions with Stripe webhooks and API backfill
                  so marketing attribution rests on server billing truth, never browser guesses.
                </p>
              </div>
            </article>

            <article className="mkt-operation mkt-operation-website">
              <div className="mkt-operation-stage mkt-operation-website-stage">
                <div className="mkt-operation-pr-window">
                  <header>
                    <span className="mkt-operation-provider">
                      <img src="/brand/providers/github.svg" alt="" />
                    </span>
                    <div>
                      <strong>Scoped Agent Key · Claude / Cursor</strong>
                      <span>@CronPulse · scope: write (no billing/send)</span>
                    </div>
                    <span className="mkt-operation-status">MCP &amp; CLI</span>
                  </header>
                  <div className="mkt-operation-file">
                    <div className="mkt-operation-file-name">Terminal · @arcolab/arcops</div>
                    <div className="mkt-operation-diff">
                      <code>
                        <span>$ arcops auth login --token ak_write_cronpulse</span>
                        <span>$ npx skills add arcolabs/arcops</span>
                        <span className="is-added">
                          + Connected MCP /api/mcp/connector · OAuth 2.1 scoped
                        </span>
                      </code>
                    </div>
                  </div>
                  <footer>
                    <span>
                      <CheckIcon aria-hidden="true" /> read &lt; write &lt; send ladder
                    </span>
                    <span>
                      <CheckIcon aria-hidden="true" /> Optional Tool Credits
                    </span>
                  </footer>
                </div>
              </div>
              <div className="mkt-operation-copy">
                <h3>OAuth 2.1 MCP, CLI &amp; Scoped Keys</h3>
                <p>
                  Connect Claude, ChatGPT, Codex, Antigravity, and Cursor with per-product{' '}
                  <code>read &lt; write &lt; send</code> keys, Agent Skills, and optional Tool
                  Credits.
                </p>
              </div>
            </article>
          </div>
        </div>
      </div>
    </section>
  );
}
