import { CheckIcon, EnvelopeSimpleIcon, TerminalWindowIcon } from '@phosphor-icons/react';
import { useState } from 'react';

const workflowSteps = [
  {
    id: 'connect',
    label: 'Connect your stack',
    copy: 'Link Google Search Console, GA4, Bing, Yandex, AI Search visibility, Stripe revenue, Cloudflare Email, and Telegram in one workspace.',
  },
  {
    id: 'agents',
    label: 'Connect your AI agents',
    copy: 'Install Arcops in Claude, ChatGPT, Codex, Antigravity, or Cursor via OAuth 2.1 MCP, CLI, and Agent Skills with scoped per-product keys (read < write < send).',
  },
  {
    id: 'approve',
    label: 'Approve in one tap',
    copy: 'Every outbound email, Telegram reply, or operational change lands as a structured approval card with PII checks and audit trail.',
  },
] as const;

type WorkflowStepId = (typeof workflowSteps)[number]['id'];

const STACK_PROVIDERS = [
  {
    name: 'Google Search Console',
    detail: 'Queries & index',
    icon: '/brand/providers/google-search-console.svg',
  },
  { name: 'Bing & Yandex', detail: 'Multi-engine webmaster', icon: '/brand/providers/bing.svg' },
  { name: 'Stripe', detail: 'Webhook & backfill revenue', icon: '/brand/providers/stripe.svg' },
  {
    name: 'Cloudflare Email',
    detail: 'Inbound & custom domains',
    icon: '/brand/providers/cloudflare.svg',
  },
  { name: 'Telegram Bot', detail: 'Live customer intake', icon: '/brand/providers/telegram.svg' },
  { name: 'GitHub', detail: 'Repo & PR context', icon: '/brand/providers/github.svg' },
] as const;

function ProductMention({ children }: { children: string }) {
  return <span className="mkt-workflow-mention">@{children}</span>;
}

function ConnectStackVisual() {
  return (
    <div className="mkt-workflow-window">
      <header className="mkt-workflow-window-head">
        <span>
          <img src="/arcops-icon.png" alt="" />
          Arcops Workspace
        </span>
        <span>6 integrations synced</span>
      </header>
      <div className="mkt-workflow-stack-grid">
        {STACK_PROVIDERS.map((provider) => (
          <article className="mkt-workflow-stack-card" key={provider.name}>
            <span className="mkt-workflow-stack-icon">
              <img src={provider.icon} alt="" />
            </span>
            <div>
              <strong>{provider.name}</strong>
              <span>{provider.detail}</span>
            </div>
            <span className="mkt-workflow-stack-state">
              <CheckIcon aria-hidden="true" weight="bold" />
            </span>
          </article>
        ))}
      </div>
      <p className="mkt-workflow-record-note">
        Shared across your workspace with per-product routing and boundaries.
      </p>
    </div>
  );
}

function LocalAgentsVisual() {
  return (
    <div className="mkt-workflow-artifacts" aria-label="Local agent CLI trace and drafted reply">
      <article className="mkt-workflow-artifact">
        <header>
          <span className="mkt-workflow-artifact-icon">
            <TerminalWindowIcon aria-hidden="true" />
          </span>
          <div>
            <strong>Claude · @CronPulse</strong>
            <span>Scoped API key: write</span>
          </div>
          <span className="mkt-workflow-draft-label">CLI + MCP</span>
        </header>
        <div className="mkt-workflow-cli-trace">
          <code>$ arcops inbox ls --site clipforge --unread</code>
          <code># 1 open thread: vat-invoice-copy (Illustrative Starter plan)</code>
          <code>$ arcops site signals --site cronpulse --days 28</code>
          <code># GSC: 7,130 clicks · Yandex: 940 clicks · 3 broken backlinks</code>
        </div>
      </article>

      <article className="mkt-workflow-artifact">
        <header>
          <span className="mkt-workflow-artifact-icon">
            <EnvelopeSimpleIcon aria-hidden="true" />
          </span>
          <div>
            <strong>Support Inbox Draft</strong>
            <span>@ClipForge · Prepared by arcops daemon</span>
          </div>
          <span className="mkt-workflow-draft-label">Needs approval</span>
        </header>
        <div className="mkt-workflow-artifact-body">
          <span className="mkt-workflow-meta">Re: Updating my billing address</span>
          <p>
            Hi Riley, you can update your VAT and billing address in Settings → Billing. Your
            receipt PDF updates automatically.
          </p>
        </div>
      </article>
    </div>
  );
}

const approvedWork = [
  { product: 'ClipForge', work: 'Email billing reply', result: 'Sent' },
  { product: 'CronPulse', work: 'Telegram webhook alert reply', result: 'Delivered' },
  { product: 'RelayKit', work: 'PR #18 canonical redirect fix', result: 'Ready' },
] as const;

function ApproveVisual() {
  return (
    <div className="mkt-workflow-window">
      <header className="mkt-workflow-window-head">
        <strong>Action Queue</strong>
        <span>2 approvals</span>
      </header>
      <div className="mkt-workflow-record-list">
        {approvedWork.map((item) => (
          <article key={item.product}>
            <div className="mkt-workflow-record-product">
              <ProductMention>{item.product}</ProductMention>
              <span>{item.work}</span>
            </div>
            <ol aria-label={`${item.work} progress`}>
              <li>
                <CheckIcon aria-hidden="true" />
                Prepared by local agent
              </li>
              <li>
                <CheckIcon aria-hidden="true" />
                PII &amp; scope checks passed
              </li>
              <li>
                <CheckIcon aria-hidden="true" />
                Approved by you
              </li>
            </ol>
            <span className="mkt-workflow-record-result">{item.result}</span>
          </article>
        ))}
      </div>
      <p className="mkt-workflow-record-note">
        Agents cannot bypass scope boundaries or send unapproved customer messages.
      </p>
    </div>
  );
}

function WorkflowVisual({ step }: { step: WorkflowStepId }) {
  return (
    <div className={`employee-lifecycle-visual mkt-workflow-visual mkt-workflow-visual-${step}`}>
      <div className="mkt-workflow-visual-inner" key={step}>
        {step === 'connect' ? <ConnectStackVisual /> : null}
        {step === 'agents' ? <LocalAgentsVisual /> : null}
        {step === 'approve' ? <ApproveVisual /> : null}
      </div>
    </div>
  );
}

export function EmployeeLifecycleDemo() {
  const [activeIndex, setActiveIndex] = useState(0);
  const activeStep = workflowSteps[activeIndex];

  return (
    <section className="employee-lifecycle" aria-labelledby="employee-lifecycle-title">
      <div className="employee-lifecycle-copy">
        <h2 id="employee-lifecycle-title">Your agents run ops. You hold the approval keys.</h2>
        <div className="employee-lifecycle-steps">
          {workflowSteps.map((step, index) => {
            const isActive = index === activeIndex;
            const panelId = `employee-lifecycle-panel-${step.id}`;

            return (
              <div
                className={`employee-lifecycle-step${isActive ? ' is-active' : ''}`}
                key={step.id}
              >
                <button
                  type="button"
                  aria-controls={panelId}
                  aria-expanded={isActive}
                  onClick={() => setActiveIndex(index)}
                >
                  <span>{String(index + 1).padStart(2, '0')}</span>
                  <strong>{step.label}</strong>
                </button>
                <div id={panelId} className="employee-lifecycle-step-panel" aria-hidden={!isActive}>
                  <div>
                    <p>{step.copy}</p>
                    <div className="employee-lifecycle-mobile-visual">
                      <WorkflowVisual step={step.id} />
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <div className="employee-lifecycle-desktop-visual">
        <WorkflowVisual step={activeStep.id} />
      </div>
    </section>
  );
}
