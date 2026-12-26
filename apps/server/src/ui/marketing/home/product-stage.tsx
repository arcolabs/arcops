import {
  CheckCircleIcon,
  PencilSimpleIcon,
  ShieldCheckIcon,
  XCircleIcon,
} from '@phosphor-icons/react';
import { useState } from 'react';

import { AiClientMark } from '@/ui/marketing/ai-client-marks';

import { HeroIllustration } from './hero-illustration';

type StageSurface = 'web' | 'mcp';
type DraftDecision = 'pending' | 'approved' | 'editing' | 'rejected';

const MCP_PULSE_PRODUCTS = [
  { name: 'ClipForge', domain: 'clipforge.app', traffic: '9.4k clicks', revenue: '$3,180 MRR' },
  { name: 'CronPulse', domain: 'cronpulse.dev', traffic: '5.3k clicks', revenue: '$1,740 MRR' },
  { name: 'RelayKit', domain: 'relaykit.io', traffic: '4.2k clicks', revenue: '$1,560 MRR' },
] as const;

function McpAgentPreview() {
  const [decision, setDecision] = useState<DraftDecision>('pending');
  const [draftText, setDraftText] = useState(
    'Hi Riley, your updated VAT receipt for May is attached below. You can also edit billing details anytime in Settings -> Billing.',
  );

  return (
    <div
      className="mkt-demo-illustration mkt-cp-illustration"
      role="group"
      aria-label="Interactive preview of Arcops MCP App running inside an AI agent"
    >
      <div className="mkt-demo-frame-area">
        <div className="mkt-demo-browser-frame mkt-cp-frame mkt-mcp-preview-frame">
          <div className="mkt-mcp-preview-topbar">
            <div className="mkt-mcp-preview-host">
              <span className="mkt-mcp-host-marks" aria-hidden="true">
                <AiClientMark id="claude" size={15} />
                <AiClientMark id="antigravity" size={15} />
                <AiClientMark id="chatgpt" size={15} />
              </span>
              <strong>Claude, Antigravity &amp; ChatGPT</strong>
              <span>Remote MCP session</span>
            </div>
            <span className="mkt-mcp-preview-scope">OAuth 2.1 · write scope</span>
          </div>

          <div className="mkt-mcp-preview-stream">
            <div className="mkt-mcp-user-msg">
              Check my portfolio pulse and draft a reply for Riley&apos;s VAT invoice ticket.
            </div>

            <div className="mkt-mcp-tool-row" aria-label="Called MCP tools">
              <span className="mkt-mcp-tool-chip">
                <i aria-hidden="true" />
                get_ops_pulse
              </span>
              <span className="mkt-mcp-tool-chip">
                <i aria-hidden="true" />
                draft_support_reply
              </span>
              <span className="mkt-mcp-tool-chip is-scope">OAuth 2.1 · write scope</span>
            </div>

            <section
              className="mkt-mcp-pulse-card"
              aria-label="SEP-1865 Ops Pulse and Approval Card"
            >
              <header className="mkt-mcp-pulse-head">
                <div className="mkt-mcp-pulse-title">
                  <img src="/arcops-icon.png" alt="" />
                  <div>
                    <strong>Arcops Ops Pulse</strong>
                    <span>SEP-1865 interactive card · Nothing auto-sends</span>
                  </div>
                </div>
                <span className="mkt-mcp-safe-badge">
                  <ShieldCheckIcon size={14} weight="fill" aria-hidden="true" />
                  PII check passed
                </span>
              </header>

              <div className="mkt-mcp-pulse-grid">
                {MCP_PULSE_PRODUCTS.map((item) => (
                  <article className="mkt-mcp-product-mini" key={item.name}>
                    <div className="mkt-mcp-product-mini-top">
                      <strong>{item.name}</strong>
                      <span>{item.domain}</span>
                    </div>
                    <div className="mkt-mcp-product-mini-metrics">
                      <span>{item.traffic}</span>
                      <strong>{item.revenue}</strong>
                    </div>
                  </article>
                ))}
              </div>

              <div className="mkt-mcp-draft-box">
                <div className="mkt-mcp-draft-head">
                  <div>
                    <span className="mkt-cp-badge">Email</span>
                    <span className="mkt-cp-product-tag">ClipForge</span>
                    <strong>Draft for Riley Chen (VAT invoice)</strong>
                  </div>
                  <span className="mkt-mcp-draft-status" data-state={decision}>
                    {decision === 'approved'
                      ? 'Approved · Ready for inbox send'
                      : decision === 'rejected'
                        ? 'Rejected · Discarded'
                        : decision === 'editing'
                          ? 'Editing draft'
                          : 'Awaiting human approval'}
                  </span>
                </div>

                {decision === 'editing' ? (
                  <textarea
                    className="mkt-mcp-draft-textarea"
                    aria-label="Edit drafted reply"
                    value={draftText}
                    onChange={(event) => setDraftText(event.target.value)}
                    rows={3}
                  />
                ) : (
                  <p className="mkt-mcp-draft-text">{draftText}</p>
                )}

                <div className="mkt-mcp-draft-actions">
                  {decision === 'pending' || decision === 'editing' ? (
                    <>
                      <button
                        type="button"
                        className="mkt-cp-approve-btn"
                        onClick={() => setDecision('approved')}
                      >
                        <CheckCircleIcon size={14} weight="bold" aria-hidden="true" />
                        Approve
                      </button>
                      <button
                        type="button"
                        className="mkt-mcp-action-btn"
                        onClick={() => setDecision(decision === 'editing' ? 'pending' : 'editing')}
                      >
                        <PencilSimpleIcon size={14} aria-hidden="true" />
                        {decision === 'editing' ? 'Done' : 'Edit'}
                      </button>
                      <button
                        type="button"
                        className="mkt-mcp-action-btn is-reject"
                        onClick={() => setDecision('rejected')}
                      >
                        <XCircleIcon size={14} aria-hidden="true" />
                        Reject
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="mkt-cp-undo-btn"
                      onClick={() => setDecision('pending')}
                    >
                      Reset preview
                    </button>
                  )}
                  <span className="mkt-mcp-draft-note">
                    Remote MCP never grants raw send scope.
                  </span>
                </div>
              </div>
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ProductStage() {
  const [surface, setSurface] = useState<StageSurface>('web');

  return (
    <div className="mkt-stage-switcher-shell">
      <div className="mkt-stage-switcher" role="tablist" aria-label="Preview Arcops surface">
        <button
          type="button"
          role="tab"
          aria-selected={surface === 'web'}
          className={`mkt-stage-switch-btn${surface === 'web' ? ' is-active' : ''}`}
          onClick={() => setSurface('web')}
        >
          Web Control Plane
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={surface === 'mcp'}
          className={`mkt-stage-switch-btn${surface === 'mcp' ? ' is-active' : ''}`}
          onClick={() => setSurface('mcp')}
        >
          Inside AI Agents (MCP)
        </button>
      </div>

      {surface === 'web' ? <HeroIllustration /> : <McpAgentPreview />}
    </div>
  );
}
