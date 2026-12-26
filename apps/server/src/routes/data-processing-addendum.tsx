import { createFileRoute, Link } from '@tanstack/react-router';

import { brand, company } from '@/ui/brand';
import { MarketingFooter } from '@/ui/marketing/footer';
import { MarketingHeader } from '@/ui/marketing/header';
import { LegalToc } from '@/ui/marketing/legal-toc';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';

export const Route = createFileRoute('/data-processing-addendum')({
  head: () => ({
    links: [{ rel: 'canonical', href: `${brand.url}/data-processing-addendum` }],
  }),
  component: DataProcessingAddendumPage,
});

const effectiveDate = 'August 31, 2026';

function DataProcessingAddendumPage() {
  return (
    <div className="mkt-page mkt-page-legal">
      <MarketingHeader />
      <main className="mkt-main">
        <div className="mkt-legal-wrap">
          <LegalToc />
          <article className="mkt-legal">
            <h1>Data Processing Addendum</h1>
            <p className="updated">Effective date: {effectiveDate}</p>

            <h2>1. Overview</h2>
            <p>
              This Data Processing Addendum (&ldquo;DPA&rdquo;) forms part of the agreement between
              a workspace customer (&ldquo;Customer&rdquo; or &ldquo;Controller&rdquo;) and{' '}
              {company.legalName} (&ldquo;Arco Labs,&rdquo; &ldquo;we,&rdquo; &ldquo;us,&rdquo; or
              &ldquo;our&rdquo;) governing the use of {brand.name} (the &ldquo;Services&rdquo;). It
              applies where privacy law, including the GDPR, the UK GDPR, the Swiss Federal Act on
              Data Protection, or the CCPA, governs the personal data Customer submits to the
              Services. Capitalized terms not defined here have the meanings in our{' '}
              <Link to="/terms-of-service">Terms of Service</Link>.
            </p>

            <h2>2. Roles</h2>
            <p>
              Customer decides what product, visitor, customer, inbox, billing, and Search Console
              data to connect and the purposes for which it is processed, and is the controller (or,
              in CCPA terms, the business) of that data. For that workspace data, Arco Labs
              processes it on Customer&apos;s documented instructions as a processor (or, in CCPA
              terms, a service provider) and does not sell it or use it for purposes other than
              providing the Services.
            </p>
            <p>
              For account, login, billing, security, and direct support information about
              Customer&apos;s members and administrators, Arco Labs is the controller, as described
              in our <Link to="/privacy-policy">Privacy Policy</Link>.
            </p>

            <h2>3. Details of processing</h2>
            <ul>
              <li>
                <strong>Data subjects:</strong> Customer&apos;s members and administrators, and the
                individuals whose data Customer submits, including product users, site visitors,
                customers, and inbox correspondents.
              </li>
              <li>
                <strong>Categories of personal data:</strong> identity and contact details; product
                events, pageviews, sessions, and attribution fields; customer and revenue records;
                inbox messages and attachments; Search Console query and dimension data; agent
                actions, approvals, signals, and audit records.
              </li>
              <li>
                <strong>Purposes:</strong> providing the data, analytics, inbox, integration, event,
                and agent-operation surfaces that make up the Services, and securing and maintaining
                them.
              </li>
              <li>
                <strong>Retention:</strong> for the term of the agreement plus the retention periods
                described in our Privacy Policy, unless law requires otherwise.
              </li>
            </ul>

            <h2>4. Processor obligations</h2>
            <p>Where Arco Labs processes personal data as a processor, it will:</p>
            <ul>
              <li>
                process personal data only on Customer&apos;s documented instructions, unless
                required to do so by law, in which case it will inform Customer before processing
                unless law prevents it;
              </li>
              <li>
                ensure that persons authorized to process personal data are subject to
                confidentiality obligations;
              </li>
              <li>
                implement and maintain appropriate technical and organizational security measures as
                described in section 8;
              </li>
              <li>
                not engage a subprocessor without a contract that imposes at least the same
                obligations as this DPA;
              </li>
              <li>
                assist Customer with its obligations to respond to data subject requests, to the
                extent the request relates to Customer&apos;s workspace data and Arco Labs can
                lawfully do so;
              </li>
              <li>
                assist Customer with its obligations relating to security, breach notification, data
                protection impact assessments, and consultation with supervisory authorities, taking
                into account the nature of the processing and the information available to Arco
                Labs; and
              </li>
              <li>
                delete or return personal data at the end of the Services in accordance with section
                12, unless law requires retention.
              </li>
            </ul>

            <h2>5. Customer responsibilities</h2>
            <p>
              Customer must provide all notices and obtain all consents required by law for the data
              it submits, including for its tracker, identity, event, inbox, Stripe, and Search
              Console data, and must give Arco Labs lawful instructions for that data. Customer is
              responsible for the accuracy and lawfulness of the data it submits, for the decisions
              of the agents and people it authorizes to use the Services, and for its own role as
              controller or business under applicable privacy law.
            </p>

            <h2>6. Subprocessors</h2>
            <p>
              Customer authorizes Arco Labs to engage the following subprocessors. Each is bound by
              a contract that protects personal data to at least the standard of this DPA.
            </p>
            <table>
              <thead>
                <tr>
                  <th>Subprocessor</th>
                  <th>Service</th>
                  <th>What it processes</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>Neon, Inc.</td>
                  <td>Managed PostgreSQL database</td>
                  <td>Hosting of workspace and account data</td>
                </tr>
                <tr>
                  <td>Zeabur</td>
                  <td>Cloud application hosting (Hetzner region)</td>
                  <td>Hosting of the Services</td>
                </tr>
                <tr>
                  <td>Stripe, Inc.</td>
                  <td>Payment processing</td>
                  <td>Billing, subscription, and payment records</td>
                </tr>
                <tr>
                  <td>Google LLC</td>
                  <td>Google sign-in and Google Search Console API</td>
                  <td>Authentication and search analytics data</td>
                </tr>
                <tr>
                  <td>Cloudflare, Inc.</td>
                  <td>CDN, edge proxy, and inbound email routing</td>
                  <td>Delivery and protection of the Services; inbound inbox email</td>
                </tr>
                <tr>
                  <td>Resend</td>
                  <td>Transactional email delivery</td>
                  <td>Login codes and service notifications</td>
                </tr>
              </tbody>
            </table>
            <p>
              Integrations that Customer connects from its own accounts (for example PostHog, Slack,
              an email provider, or another analytics source) are Customer&apos;s processors, not
              Arco Labs&apos;s subprocessors, and remain governed by their own terms.
            </p>
            <p>
              Arco Labs will provide notice of any intended change to this subprocessor list by
              updating this page.
            </p>

            <h2>7. International transfers</h2>
            <p>
              Personal data may be processed in the United States and other countries where Arco
              Labs and its subprocessors operate. This DPA does not by itself incorporate a transfer
              mechanism; where a customer needs Standard Contractual Clauses or another safeguard
              for its transfers, the parties can agree on the applicable terms in a signed order
              form.
            </p>

            <h2>8. Security measures</h2>
            <p>
              Arco Labs maintains technical and organizational security measures appropriate to the
              risk, including:
            </p>
            <ul>
              <li>encryption of data in transit over HTTPS;</li>
              <li>encryption at rest for sensitive integration credentials using AES-256-GCM;</li>
              <li>managed PostgreSQL infrastructure with access controls and encryption;</li>
              <li>
                organization and site access boundaries, per-organization API rate limits, and audit
                logging of privileged actions;
              </li>
              <li>verified webhook signatures and fail-closed tenant checks on data access; and</li>
              <li>segregated database access through a tenant-aware access layer.</li>
            </ul>

            <h2>9. Confidentiality</h2>
            <p>
              Arco Labs and any person authorized to process personal data under this DPA will keep
              that data confidential, except where disclosure is required by law or authorized by
              Customer.
            </p>

            <h2>10. Data breach</h2>
            <p>
              Arco Labs will notify Customer without undue delay after becoming aware of a breach of
              security leading to the accidental or unlawful destruction, loss, alteration, or
              unauthorized disclosure of, or access to, personal data processed under this DPA,
              where such notification is required by applicable law, and will provide reasonable
              information and assistance so Customer can meet its own notification obligations.
            </p>

            <h2>11. Audit</h2>
            <p>
              Upon Customer&apos;s written request and no more than once per year, Arco Labs will
              make available information reasonably necessary to demonstrate compliance with this
              DPA, subject to confidentiality obligations and to Customer covering reasonable costs
              of any audit that goes beyond that information.
            </p>

            <h2>12. Return and deletion</h2>
            <p>
              At the end of the Services, upon Customer&apos;s request, Arco Labs will delete or
              return the personal data processed under this DPA in accordance with the retention and
              deletion practices in our <Link to="/privacy-policy">Privacy Policy</Link>, unless
              applicable law requires retention. Deleting an individual login is separate from
              deleting a workspace, and does not silently delete workspace-owned data.
            </p>

            <h2>13. CCPA terms</h2>
            <p>
              For personal information subject to the California Consumer Privacy Act, Arco Labs
              processes that information as a service provider on Customer&apos;s behalf, will not
              retain, use, or disclose it for a purpose other than providing the Services (or as
              otherwise permitted by the CCPA), and will not combine it with personal information it
              receives from, or on behalf of, another person except as permitted by law. Arco Labs
              does not sell or share personal information and has no actual knowledge of any sale or
              sharing of personal information of anyone under 16.
            </p>

            <h2>14. Liability and governing law</h2>
            <p>
              Each party&apos;s liability under this DPA is subject to the exclusions and
              limitations of liability in the Terms of Service, and this DPA does not expand either
              party&apos;s aggregate liability beyond the limits in those Terms. This DPA is
              governed by the laws of the State of Wyoming and the dispute provisions of the Terms
              of Service apply.
            </p>

            <h2>15. Contact</h2>
            <p>
              Questions about this DPA, including subprocessor changes, can be sent to{' '}
              <a href={`mailto:${brand.contact.email}`}>{brand.contact.email}</a>.
            </p>
          </article>
        </div>
      </main>
      <MarketingFooter />
    </div>
  );
}
