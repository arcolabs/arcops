import { createFileRoute } from '@tanstack/react-router';

import { brand, company } from '@/ui/brand';
import { MarketingFooter } from '@/ui/marketing/footer';
import { MarketingHeader } from '@/ui/marketing/header';
import { LegalToc } from '@/ui/marketing/legal-toc';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';

export const Route = createFileRoute('/privacy-policy')({
  head: () => ({
    links: [{ rel: 'canonical', href: `${brand.url}/privacy-policy` }],
  }),
  component: PrivacyPolicyPage,
});

const lastUpdated = 'August 31, 2026';

function PrivacyPolicyPage() {
  return (
    <div className="mkt-page mkt-page-legal">
      <MarketingHeader />
      <main className="mkt-main">
        <div className="mkt-legal-wrap">
          <LegalToc />
          <article className="mkt-legal">
            <h1>Privacy Policy</h1>
            <p className="updated">Last updated: {lastUpdated}</p>

            <h2>1. Introduction</h2>
            <p>
              This Privacy Policy explains how {company.legalName} (&ldquo;Arco Labs,&rdquo;
              &ldquo;we,&rdquo; &ldquo;us,&rdquo; or &ldquo;our&rdquo;) collects, uses, discloses,
              and protects information when you visit {brand.name}, use our workspace, or use our
              tracker, API, CLI, MCP server, events, webhooks, and related Services. It describes
              our practices as a service provider to workspace customers and as the controller of
              account and service information.
            </p>

            <h2>2. Scope and roles</h2>
            <p>
              A workspace customer decides what product, visitor, customer, inbox, billing, and
              Search Console data to connect. For that workspace data, Arco Labs generally processes
              information on the customer&apos;s instructions to provide the Services. The customer
              is responsible for its notices, consents, lawful basis, and requests from people whose
              data it sends to Arcops. For account, security, billing, and direct support
              information, Arco Labs determines the purposes and means of processing.
            </p>

            <h2>3. Information you provide</h2>
            <ul>
              <li>
                <strong>Account and identity:</strong> name, email address, profile details, login
                and session records, and connected Google sign-in information.
              </li>
              <li>
                <strong>Workspace configuration:</strong> organization membership, site names and
                domains, allowed origins, lifecycle definitions, experiments, releases, and
                settings.
              </li>
              <li>
                <strong>Integration credentials:</strong> Stripe API and webhook secrets, Search
                Console OAuth tokens, email or Cloudflare connection details, and other credentials
                you choose to connect. Sensitive credentials are encrypted at rest.
              </li>
              <li>
                <strong>Workspace data:</strong> product events, pageviews, sessions, identities,
                accounts, attribution fields, revenue records, inbox messages, attachments, event
                deliveries, agent actions, approvals, signals, and audit records that a workspace
                sends or generates.
              </li>
              <li>
                <strong>Communications and billing:</strong> support requests, feedback,
                subscription or plan metadata, invoices, and payment-provider identifiers. Payment
                providers process full payment card details.
              </li>
            </ul>

            <h2>4. Information collected automatically</h2>
            <p>
              We collect technical and usage information when you use the Services, such as IP
              address and approximate location derived from edge headers, browser and device
              information, pages and features used, referring URL, timestamps, request and error
              logs, and performance information. Our tracking script collects the event fields
              configured by a workspace, including pageviews, custom events, UTM values, session
              identifiers, and trusted product user or account identifiers. The tracker does not
              turn an untrusted browser identity into a Stripe identity.
            </p>

            <h2>5. Cookies and similar technologies</h2>
            <p>
              The Arcops website and workspace use cookies and similar browser storage for the
              categories described below. The Arcops tracking script is a first-party script that
              runs on a workspace&apos;s site; it keeps a short-lived session identifier in browser
              session storage and does not require a third-party advertising cookie.
            </p>
            <table>
              <thead>
                <tr>
                  <th>Category</th>
                  <th>What we use it for</th>
                  <th>Duration</th>
                  <th>Examples</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Strictly necessary</td>
                  <td>
                    Signing in, protecting accounts, CSRF and security checks, and processing
                    invitations. The Services cannot function without these.
                  </td>
                  <td>Session, or up to 30 days where you choose to stay signed in</td>
                  <td>Better Auth session and CSRF cookies, sign-in state</td>
                </tr>
                <tr>
                  <td>First-party analytics</td>
                  <td>
                    Understanding how the website, workspace, and public interfaces are used so we
                    can operate, maintain, and improve them.
                  </td>
                  <td>Session</td>
                  <td>Our own product pageview pipeline and session identifiers</td>
                </tr>
              </tbody>
            </table>
            <p>
              We do not currently set advertising cookies or cross-site tracking cookies on our own
              site, and the tracking script does not use them. Your browser controls can block or
              delete cookies and site storage; disabling essential mechanisms may prevent sign-in or
              parts of the workspace from working.
            </p>

            <h2>6. Connected accounts and data sources</h2>
            <p>
              If a workspace connects Google Search Console, Stripe, Cloudflare, an email channel,
              or another provider, we process the data made available through the selected scopes.
              Search Console queries and dimensions are cached for product reporting. Stripe
              customers, subscriptions, invoices, charges, refunds, disputes, and webhook events
              support revenue reporting and reconciliation. Provider permissions can be revoked from
              the provider or workspace settings. Each provider&apos;s own privacy policy also
              applies.
            </p>

            <h2>7. How we use information</h2>
            <ul>
              <li>
                Provide, secure, troubleshoot, and improve the Services and their public interfaces.
              </li>
              <li>
                Join the acquisition, product, lifecycle, revenue, and customer facts a workspace
                asks us to process.
              </li>
              <li>
                Authenticate users and API keys, enforce organization and site boundaries,
                rate-limit requests, and record audit events.
              </li>
              <li>
                Run requested synchronization, reconciliation, delivery, and maintenance jobs.
              </li>
              <li>
                Respond to support, send service notices, process billing, and communicate changes.
              </li>
              <li>Detect fraud, abuse, security incidents, and violations of our Terms.</li>
              <li>
                Generate aggregated or de-identified operational insights, such as reliability and
                feature usage, without exposing a workspace&apos;s raw content.
              </li>
            </ul>
            <p>
              Arcops does not contain an in-product language model. We do not use a workspace&apos;s
              raw content to train our own foundation model. An external coding agent may read or
              act on data only through the interfaces and credentials a workspace authorizes.
            </p>

            <h2>8. How we share information</h2>
            <p>We may disclose information:</p>
            <ul>
              <li>
                to infrastructure, hosting, database, email, authentication, monitoring, and payment
                providers that process it under our instructions;
              </li>
              <li>
                to a connected provider when a workspace requests a sync, publish, delivery, or
                other integration action;
              </li>
              <li>
                to workspace members and agents authorized by that workspace, subject to its roles,
                scopes, and approvals;
              </li>
              <li>
                when required by law, legal process, or a valid safety or security request; or
              </li>
              <li>
                in connection with a merger, financing, reorganization, or sale, subject to
                appropriate confidentiality protections.
              </li>
            </ul>
            <p>
              We do not sell personal information or share workspace event data for cross-context
              behavioral advertising. We do not disclose a workspace&apos;s raw inbox, billing, or
              analytics content to another workspace.
            </p>

            <h2>9. Legal bases</h2>
            <p>
              Where privacy law requires a legal basis, we process account and service information
              to perform a contract, pursue legitimate interests such as security and reliability,
              comply with law, or with consent where we request it. For workspace data, the relevant
              workspace customer determines its own legal bases and notices, and Arco Labs acts on
              that customer&apos;s instructions.
            </p>

            <h2>10. European privacy rights</h2>
            <p>
              If you are in the European Economic Area, the United Kingdom, or Switzerland, you may
              have the right to:
            </p>
            <ul>
              <li>access the personal information we hold about you and receive a copy;</li>
              <li>correct inaccurate or incomplete personal information;</li>
              <li>request deletion of personal information where permitted by law;</li>
              <li>
                restrict or object to processing, including where we rely on legitimate interests;
              </li>
              <li>
                receive your personal information in a structured, machine-readable format (data
                portability); and
              </li>
              <li>withdraw consent at any time where processing is based on consent.</li>
            </ul>
            <p>
              You may also lodge a complaint with your local data protection supervisory authority.
              For personal information that a workspace controls, we will coordinate with that
              workspace customer so it can respond to the request.
            </p>

            <h2>11. U.S. state privacy rights</h2>
            <p>
              Residents of California and other states with comprehensive privacy laws (such as
              Colorado, Connecticut, Utah, and Virginia) may have rights to know, access, correct,
              delete, and opt out of certain processing, and to not be discriminated against for
              exercising those rights.
            </p>
            <p>
              We do not sell personal information, and we do not share workspace event data for
              cross-context behavioral advertising. We have no actual knowledge that we sell or
              share the personal information of anyone under 16. If you are a California resident,
              the categories of personal information we may collect are described in sections 3, 4,
              5, and 6, and the categories of recipients are described in section 8.
            </p>

            <h2>12. Data subject requests</h2>
            <p>
              To exercise a privacy right, send your request to{' '}
              <a href={`mailto:${brand.contact.email}`}>{brand.contact.email}</a>. We may verify
              your identity and may need to coordinate with the workspace customer that controls the
              data before we can respond. We aim to respond within the period required by law and
              will let you know if we need more time or more information. If you are unhappy with
              our response, you may ask us to reconsider.
            </p>

            <h2>13. Retention and deletion</h2>
            <p>
              We retain information only as long as needed for the purposes in this Policy, a
              workspace&apos;s use of the Services, security and accounting, legal obligations, or
              dispute resolution. Current retention behavior includes:
            </p>
            <ul>
              <li>
                Better Auth profile, session, and connected-account records remain while a login
                account is active; deleting them runs through the request channel in section 12.
              </li>
              <li>
                Workspace sites, analytics, inbox, integrations, agent history, audit, and
                transaction facts generally remain while the workspace is active; there is no
                general scheduled purge of active analytics.
              </li>
              <li>Search Console cache records are pruned after up to 365 days.</li>
              <li>
                Raw Stripe webhook payloads and raw outbound event payloads are nulled after 30
                days; the limited idempotency, delivery, audit, and transaction facts needed for
                integrity may remain.
              </li>
              <li>Terminal event-delivery attempts may be removed after 90 days.</li>
            </ul>
            <p>
              A personal account and a workspace are different owners. Deleting an individual login
              removes that person&apos;s identity and access; it does not silently delete the
              organization&apos;s sites or operational history. A workspace owner may contact us
              about workspace-level deletion, subject to verification, legal holds, backups, and the
              retention facts above.
            </p>

            <h2>14. Security</h2>
            <p>
              We use HTTPS in transit, managed PostgreSQL infrastructure, access controls, rate
              limits, audit logging, and AES-256-GCM encryption at rest for sensitive integration
              credentials. No security measure is perfect, and you are responsible for protecting
              credentials, devices, API keys, and the systems that send data to Arcops. If you
              believe there is a security issue, contact us promptly and do not include unnecessary
              secrets or personal information.
            </p>

            <h2>15. International processing</h2>
            <p>
              Arco Labs and our service providers may process information in the United States and
              other countries where they operate. Those places may have different data-protection
              rules. Where a customer&apos;s transfers require a safeguard, we agree on the
              applicable terms with that customer.
            </p>

            <h2>16. Children</h2>
            <p>
              The Services are not directed to children under 13, or a higher age where local law
              requires. We do not knowingly collect a child&apos;s personal information. Contact us
              if you believe a child has sent us information so we can review and remove it where
              appropriate.
            </p>

            <h2>17. Third-party links and services</h2>
            <p>
              The Services may link to or interoperate with third-party websites, platforms, and
              software. Their privacy practices, terms, and security are outside our control. Review
              those policies before connecting an account or sending data.
            </p>

            <h2>18. Changes</h2>
            <p>
              We may update this Policy as the Services, law, or data practices change. We will post
              the revised version and update the date above. If a change is material, we will
              provide additional notice when reasonable.
            </p>

            <h2>19. Contact</h2>
            <p>
              Privacy questions and rights requests can be sent to{' '}
              <a href={`mailto:${brand.contact.email}`}>{brand.contact.email}</a>. You may also
              write to {company.legalName}, {company.addressLines.join(', ')}.
            </p>
          </article>
        </div>
      </main>
      <MarketingFooter />
    </div>
  );
}
