import type { OpsIssueKind } from '@/db/schema/ops-issues';

export type OpsIssuePlaybook = {
  summary: string;
  steps: string[];
  recommended_commands: string[];
  verification_hint: string;
};

type PlaybookInput = {
  id: number;
  kind: OpsIssueKind;
  fingerprint: string;
  title: string;
  evidenceJson?: Record<string, unknown> | null;
};

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function buildOpsIssuePlaybook(issue: PlaybookInput, siteDomain: string): OpsIssuePlaybook {
  const ev = (issue.evidenceJson ?? {}) as Record<string, unknown>;
  const targetUrl =
    str(ev.url) ?? (Array.isArray(ev.urls) ? str(ev.urls[0]) : null) ?? `https://${siteDomain}/`;

  switch (issue.kind) {
    case 'revenue_anomaly': {
      if (issue.fingerprint === 'revenue_zero_24h') {
        return {
          summary: `Succeeded Stripe revenue for ${siteDomain} dropped to $0 over the past 24h despite prior 7d baseline activity.`,
          steps: [
            'Check recent checkout, pricing, and Stripe webhook logs for failed payments or broken checkout routes.',
            'Verify the live checkout flow and Stripe webhook endpoint signature secret in production.',
            'Confirm whether Stripe charges are landing in the expected account and being ingested into Arcops.',
          ],
          recommended_commands: [
            `arcops issue show ${issue.id}`,
            `arcops issue verify ${issue.id}`,
          ],
          verification_hint:
            'Instant probe passes automatically once at least one succeeded Stripe charge is recorded in the trailing 24h.',
        };
      }
      if (issue.fingerprint === 'webhook_silence_72h') {
        return {
          summary: `No Stripe webhook events were received for ${siteDomain} in the last 72h.`,
          steps: [
            'Inspect Stripe Dashboard -> Developers -> Webhooks for recent delivery errors or disabled endpoints.',
            'Verify the webhook signing secret and endpoint URL configured for this site.',
            'Replay or trigger a test webhook event to restore real-time billing ingestion.',
          ],
          recommended_commands: [
            `arcops issue show ${issue.id}`,
            `arcops issue verify ${issue.id}`,
          ],
          verification_hint:
            'Instant probe passes once a new Stripe webhook event is received within the trailing 72h window.',
        };
      }
      return {
        summary: `24h refund rate spiked above 25% of trailing 30d gross revenue for ${siteDomain}.`,
        steps: [
          'Review recent refunded charges in Stripe and support threads for common product or billing complaints.',
          'Check for buggy subscription renewals, duplicate charges, or failing post-purchase provisioning.',
          'Document the root cause and ship any required billing/UX fix.',
        ],
        recommended_commands: [
          `arcops issue show ${issue.id}`,
          `arcops issue submit ${issue.id} --pr <pr-url>`,
        ],
        verification_hint:
          'Monitored over a 7-day metric window after submission to confirm refund volume normalizes.',
      };
    }

    case 'gsc_drop':
      return {
        summary: `Google Search Console detected a significant organic traffic or CTR drop for ${siteDomain}.`,
        steps: [
          'Inspect the affected pages and query drops in evidence_json and run a fresh SEO audit.',
          'Check recent deployments for accidental title/meta regressions, canonical changes, robots/noindex tags, or broken routes.',
          'Verify top landing pages return HTTP 200 with intended indexable metadata and structured content.',
        ],
        recommended_commands: [
          `arcops seo audit ${siteDomain}`,
          `arcops issue show ${issue.id}`,
          `arcops issue submit ${issue.id} --pr <pr-url>`,
        ],
        verification_hint:
          'Evaluated automatically over a 7-day metric window once GSC metrics stabilize above the drop threshold.',
      };

    case 'url_probe':
      return {
        summary: `Live URL health probe flagged ${targetUrl} (${str(ev.metric) ?? 'HTTP/SEO error'}).`,
        steps: [
          `Fetch ${targetUrl} and inspect HTTP status, canonical tag, and robots directives.`,
          'Fix routing, server errors, unintended x-robots-tag/meta noindex, or mismatched canonical URLs in the site repository.',
          'Open a Draft PR with the fix and run verification after deployment.',
        ],
        recommended_commands: [
          `arcops issue show ${issue.id}`,
          `arcops seo audit ${siteDomain}`,
          `arcops issue verify ${issue.id}`,
        ],
        verification_hint:
          'Instant probe re-fetches the target URL and passes when HTTP < 400 and all SEO probe checks are clean.',
      };

    case 'authority_broken_backlink':
      return {
        summary: `External referring domains point to broken URL ${targetUrl} on ${siteDomain}.`,
        steps: [
          'Inspect evidence_json for referring source URLs and the exact broken target path.',
          'Restore the route or add a permanent 301/308 redirect from the broken path to the canonical live destination.',
          'Verify the target URL returns HTTP 2xx (after redirects) without hitting internal or error pages.',
        ],
        recommended_commands: [
          `arcops authority broken ${siteDomain}`,
          `arcops issue show ${issue.id}`,
          `arcops issue verify ${issue.id}`,
        ],
        verification_hint:
          'Instant probe performs an SSRF-safe live HTTP HEAD/GET check on the target URL and passes on HTTP 2xx.',
      };

    case 'fact_sheet_stale':
      return {
        summary: `One or more Fact Sheet nodes for ${siteDomain} passed stale_after and may mislead support drafts.`,
        steps: [
          'Review the stale policy or auto-derived fact paths listed in evidence_json.',
          'Verify current pricing, limits, and refund rules against the codebase and update the Fact Sheet.',
          'Push updated facts from CI or refresh policy stale_after timestamps in Arcops.',
        ],
        recommended_commands: [`arcops issue show ${issue.id}`, `arcops issue verify ${issue.id}`],
        verification_hint:
          'Instant probe passes once all active Fact Sheet nodes have valid future stale_after dates and non-stale status.',
      };

    case 'integration_health':
      return {
        summary: `A connected integration for ${siteDomain} (${str(ev.provider) ?? 'provider'}) is reporting an unhealthy state.`,
        steps: [
          'Check integration credentials, OAuth token status, DNS records, or daemon heartbeat health.',
          'Reconnect or re-authorize the failing integration in Arcops Settings.',
          'Run issue verification to confirm the connection health check turns green.',
        ],
        recommended_commands: [`arcops issue show ${issue.id}`, `arcops issue verify ${issue.id}`],
        verification_hint:
          'Instant probe re-checks the underlying integration health record in Arcops.',
      };

    case 'support_pattern':
      return {
        summary: `Recurring customer support pattern detected for ${siteDomain}: ${issue.title}.`,
        steps: [
          'Review the clustered customer threads and error reports referenced in evidence_json.',
          'Reproduce the underlying product/documentation bug in the repository and implement a durable fix.',
          'Submit a Draft PR and update the site Fact Sheet if user-facing behavior changed.',
        ],
        recommended_commands: [
          `arcops issue show ${issue.id}`,
          `arcops issue submit ${issue.id} --pr <pr-url>`,
        ],
        verification_hint:
          'Requires manual verification or follow-up check after the fix ships to production.',
      };

    case 'yandex_site_problem':
      return {
        summary: `Yandex Webmaster diagnostics flagged a ${str(ev.yandex_severity) ?? 'critical'} issue (${str(ev.problem_type) ?? 'site_problem'}) for ${siteDomain}.`,
        steps: [
          `Open Analytics -> Organic Search -> Yandex for ${siteDomain} (/analytics?section=search&provider=yandex) to inspect the active diagnostic and SQI/index impact.`,
          'Resolve the underlying technical, SSL, robots.txt, sitemap, or HTTP status issue in the site repository or hosting setup.',
          'Trigger a snapshot refresh in Arcops or submit affected URLs via the Yandex Recrawl modal once deployed.',
        ],
        recommended_commands: [`arcops issue show ${issue.id}`, `arcops seo audit ${siteDomain}`],
        verification_hint:
          'Auto-resolves when Yandex Webmaster diagnostics clears the problem from PRESENT state.',
      };

    case 'manual':
    default:
      return {
        summary: `Operator-tracked issue for ${siteDomain}: ${issue.title}.`,
        steps: [
          'Review the issue summary and evidence_json.',
          'Implement the required fix or operational change and open a PR if code changes are needed.',
          'Submit the resolution note / PR URL and mark the issue verified.',
        ],
        recommended_commands: [
          `arcops issue show ${issue.id}`,
          `arcops issue submit ${issue.id} --pr <pr-url>`,
        ],
        verification_hint:
          'Requires operator confirmation or manual verification to mark resolved.',
      };
  }
}
