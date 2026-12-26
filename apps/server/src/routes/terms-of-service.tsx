import { createFileRoute, Link } from '@tanstack/react-router';

import { brand, company } from '@/ui/brand';
import { MarketingFooter } from '@/ui/marketing/footer';
import { MarketingHeader } from '@/ui/marketing/header';
import { LegalToc } from '@/ui/marketing/legal-toc';
import '@/ui/app.css';
import '@/ui/marketing/marketing.css';

export const Route = createFileRoute('/terms-of-service')({
  head: () => ({
    links: [{ rel: 'canonical', href: `${brand.url}/terms-of-service` }],
  }),
  component: TermsOfServicePage,
});

const effectiveDate = 'August 22, 2026';

function TermsOfServicePage() {
  return (
    <div className="mkt-page mkt-page-legal">
      <MarketingHeader />
      <main className="mkt-main">
        <div className="mkt-legal-wrap">
          <LegalToc />
          <article className="mkt-legal">
            <h1>Terms of Service</h1>
            <p className="updated">Effective date: {effectiveDate}</p>

            <h2>1. Introduction</h2>
            <p>
              These Terms govern your access to and use of {brand.name}, including our website,
              workspace, tracking script, analytics, API, CLI, MCP server, events, webhooks, and
              related services (collectively, the &ldquo;Services&rdquo;). By accessing or using the
              Services, you agree to these Terms. If you use the Services for an organization, you
              represent that you have authority to bind that organization.
            </p>

            <h2>2. Your Services Provider</h2>
            <p>
              The Services are provided by {company.legalName}, a Wyoming limited liability company
              (&ldquo;Arco Labs,&rdquo; &ldquo;we,&rdquo; &ldquo;us,&rdquo; or &ldquo;our&rdquo;).
              Our contact details are {company.addressLines.join(', ')} and{' '}
              <a href={`mailto:${brand.contact.email}`}>{brand.contact.email}</a>.
            </p>

            <h2>3. Eligibility and authority</h2>
            <p>
              You must be legally able to enter a contract where you live. The Services are intended
              for business and professional use. You may not use the Services if doing so is
              prohibited by applicable law, export controls, or sanctions. If you invite teammates,
              you are responsible for making sure they are authorized to access your organization
              and its data.
            </p>

            <h2>4. Accounts, workspaces, and API keys</h2>
            <p>
              You must provide accurate account information and keep login credentials, workspace
              invitations, and API keys confidential. You are responsible for activity under your
              account and for promptly revoking credentials that may be compromised. A workspace
              controls its sites, integrations, analytics, inbox records, agent history, audit
              records, and organization-scoped API keys. Removing one person&apos;s membership does
              not transfer ownership of workspace data or delete it.
            </p>

            <h2>5. The Services</h2>
            <p>
              Arcops provides a data, Agent, and controlled-action layer for founder-led growth.
              Depending on your configuration, the Services can collect product events, connect
              acquisition and billing facts, model product users and accounts, define lifecycle
              milestones, record experiments and releases, surface durable signals, and expose those
              facts through the workspace, API, CLI, MCP, events, or webhooks.
            </p>
            <p>
              Arcops may use a bounded Agent runtime to inspect connected evidence, form hypotheses,
              prepare code changes, and report outcomes. Agent output can be incomplete or wrong.
              Coding, merge, publish, and other consequential actions remain subject to the scopes
              and approval gates shown in the Product. You remain responsible for those approvals
              and for actions taken through connected systems.
            </p>

            <h2>6. Your data and responsibilities</h2>
            <p>
              You retain ownership of data, content, events, messages, and configuration that you
              submit to or collect through the Services (&ldquo;Your Data&rdquo;). You grant Arco
              Labs the limited rights needed to host, process, secure, display, transmit, and back
              up Your Data to provide the Services. We may use aggregated or de-identified
              operational information to operate, secure, and improve the Services.
            </p>
            <p>
              You are responsible for the lawfulness, accuracy, and permissions behind Your Data. If
              you install the tracker or send identity, event, inbox, Stripe, or Search Console
              data, you must provide all notices and obtain all consents required by applicable law
              and by the terms of the connected provider. Do not send secrets, sensitive personal
              information, or data you are not authorized to process.
            </p>

            <h2>7. Third-party accounts and integrations</h2>
            <p>
              You may connect Stripe, Google Search Console, Cloudflare, Google sign-in, email, and
              other third-party systems. Those systems are governed by their own terms and privacy
              policies. You authorize us to access only the scopes and credentials you configure,
              and you may disconnect an integration at any time. We are not responsible for a third
              party&apos;s availability, data quality, changes, or acts. A connected provider may
              limit or revoke access without notice.
            </p>

            <h2>8. Agent actions and acceptable use</h2>
            <p>
              You must review scopes and approvals before allowing an agent to write data, send an
              event, or call an external action. You may not:
            </p>
            <ul>
              <li>
                use the Services to violate law, privacy rights, or a third party&apos;s terms;
              </li>
              <li>
                access another organization, account, site, credential, or endpoint without
                authorization;
              </li>
              <li>
                send malware, destructive payloads, unlawful content, or data that creates an
                unreasonable security risk;
              </li>
              <li>
                probe, scan, reverse engineer, bypass rate limits, or interfere with the Services or
                another customer&apos;s use;
              </li>
              <li>
                use the Services to build a competing service from non-public information, resell
                access, or share credentials without our written permission; or
              </li>
              <li>
                use automated actions in a way that sends unsolicited messages or violates
                anti-spam, consumer-protection, or platform rules.
              </li>
            </ul>

            <h2>9. Pre-Checkout planning, trials, subscriptions, and billing</h2>
            <p>
              Your website analysis and initial evidence-backed opportunities may be available
              without charge. Planning does not automatically start a trial or paid subscription.
              You must separately authorize Stripe Checkout for a specific Website and provide a
              payment method.
            </p>
            <p>
              <strong>Arcops Growth subscription.</strong> Each Website is billed separately at $99
              USD per month. The first subscription for an eligible Website includes a free trial of
              the complete service that ends when three deliverables have shipped (a deliverable
              ships when Arcops verifies it live on your production site) or after 30 days,
              whichever comes first. Each Website may use the trial once. When the trial ends, the
              subscription renews automatically at $99 USD per month until canceled; canceling
              during the trial prevents the first charge.
            </p>
            <p>
              <strong>What is included.</strong> The subscription includes continuous monitoring of
              your Website&apos;s search performance, opportunity reports, weekly and monthly
              reports, and an unlimited number of deliverables, subject to your review and approval
              and to the fair-use terms below. Nothing is published to your Website without your
              approval, and you are not charged per deliverable.
            </p>
            <p>
              <strong>Fair use.</strong> Deliverables are unlimited for the normal operation of one
              Website. If usage of a Website substantially exceeds normal operation, for example
              sustained automated volume beyond what one Website&apos;s organic search work
              requires, Arcops may pause new work for that Website and will contact you to agree on
              a path forward. Arcops will not charge you additional fees without your prior
              agreement.
            </p>
            <p>
              <strong>Billing.</strong> Taxes may be added where required. You can manage payment
              methods, invoices, and cancellation through the Stripe Customer Portal. After a paid
              period starts, cancellation takes effect at the end of the current paid period; work
              already started may be completed, and your history, reports, and the ability to undo
              published changes remain available.
            </p>
            <p>
              Except where law requires otherwise or we confirm a duplicate or erroneous charge,
              payments are non-refundable. A payment provider processes full payment-card details;
              we store only provider identifiers and subscription facts needed to operate the
              Services. If payment becomes past due, we may stop new coding Work while allowing
              already accepted Work to reach a safe stopping point. Product history and an available
              safety rollback are not disabled solely because a subscription ended.
            </p>

            <h2>10. Intellectual property</h2>
            <p>
              The Services, software, designs, documentation, trademarks, and other materials we
              provide are owned by Arco Labs or our licensors and are protected by law. Subject to
              these Terms, we grant you a limited, non-exclusive, non-transferable right to use the
              Services for your internal business operations. No rights are granted by implication.
              Third-party and open-source components remain subject to their own licenses.
            </p>
            <p>
              You may send feedback or suggestions. We may use them without restriction or
              compensation, provided we do not identify you or disclose Your Data as the source of
              the feedback.
            </p>

            <h2>11. Privacy</h2>
            <p>
              Our <Link to="/privacy-policy">Privacy Policy</Link> explains how we collect and
              process information. It is part of these Terms. If you process personal data through
              the Services, you remain responsible for your role as controller or business and for
              any agreement or notice required with the people whose data you submit. Where
              applicable law requires, our{' '}
              <Link to="/data-processing-addendum">Data Processing Addendum</Link> sets out the
              terms on which we process that data on your behalf.
            </p>

            <h2>12. Availability, data retention, and changes</h2>
            <p>
              We work to keep the Services available, but we do not promise uninterrupted or
              error-free operation. Maintenance, provider outages, network failures, security
              events, and changes in law can affect availability. Analytics and workspace records
              are generally retained while the workspace remains active. Search Console cache data
              is pruned after its documented retention window; raw Stripe webhook and outbound event
              payloads are pruned after 30 days, while limited delivery, audit, security, and
              transaction records may be retained for integrity, legal, and dispute purposes. We may
              change or discontinue a feature, with notice where reasonable.
            </p>

            <h2>13. Suspension and termination</h2>
            <p>
              You may stop using the Services at any time. We may suspend or terminate access if you
              breach these Terms, create a security or legal risk, fail to pay an amount due, or if
              we discontinue the Services. We will use reasonable efforts to provide notice when it
              is safe and practical. On termination, your license ends and we may delete or
              de-identify data according to our retention practices and legal obligations. Deleting
              a personal login is separate from deleting an organization workspace; it does not
              silently delete workspace-owned operational history.
            </p>

            <h2>14. Disclaimers</h2>
            <p>
              TO THE MAXIMUM EXTENT PERMITTED BY LAW, THE SERVICES ARE PROVIDED &ldquo;AS IS&rdquo;
              AND &ldquo;AS AVAILABLE.&rdquo; WE DISCLAIM ALL EXPRESS OR IMPLIED WARRANTIES,
              INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, NON-INFRINGEMENT,
              ACCURACY, AND THAT THE SERVICES WILL PRODUCE A PARTICULAR GROWTH, REVENUE, SECURITY,
              OR BUSINESS RESULT. DATA FROM CONNECTED PROVIDERS MAY BE DELAYED, INCOMPLETE, OR
              INCORRECT. YOU MUST VALIDATE IMPORTANT RESULTS BEFORE ACTING.
            </p>

            <h2>15. Limitation of liability</h2>
            <p>
              TO THE MAXIMUM EXTENT PERMITTED BY LAW, ARCO LABS AND ITS AFFILIATES, OFFICERS,
              EMPLOYEES, AND LICENSORS WILL NOT BE LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL,
              CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES, OR FOR LOST PROFITS, REVENUE, DATA,
              GOODWILL, OR BUSINESS INTERRUPTION. OUR TOTAL LIABILITY FOR ALL CLAIMS RELATED TO THE
              SERVICES WILL NOT EXCEED THE GREATER OF (A) THE AMOUNT YOU PAID US FOR THE SERVICES IN
              THE THREE MONTHS BEFORE THE EVENT OR (B) US$100. These limits do not apply where
              prohibited by law.
            </p>

            <h2>16. Indemnity</h2>
            <p>
              To the extent permitted by law, you will defend and indemnify Arco Labs and its
              affiliates, officers, employees, and licensors against claims, losses, liabilities,
              and expenses arising from Your Data, your use of the Services, your breach of these
              Terms, or your violation of law or a third party&apos;s rights.
            </p>

            <h2>17. Export controls and sanctions</h2>
            <p>
              You may not use or export the Services in violation of United States export laws or
              sanctions, or provide access to a person or country subject to a government embargo or
              restricted-party list.
            </p>

            <h2>18. Governing law and disputes</h2>
            <p>
              These Terms are governed by the laws of the State of Wyoming, without regard to
              conflict-of-law rules. Any dispute that cannot be resolved informally will be brought
              exclusively in the state or federal courts located in Sheridan County, Wyoming, and
              you consent to their jurisdiction, except where applicable law requires another forum.
            </p>

            <h2>19. Changes and miscellaneous</h2>
            <p>
              We may update these Terms as the Services change. We will post the revised version and
              update the effective date; material changes will receive reasonable additional notice.
              If a provision is unenforceable, the remaining provisions remain in effect. These
              Terms, the Privacy Policy, and any written order or agreement are the entire agreement
              about the Services and supersede prior statements on the same topic. You may not
              assign these Terms without our consent; we may assign them in connection with a
              reorganization or sale of the Services.
            </p>

            <h2>20. Contact</h2>
            <p>
              Questions about these Terms can be sent to{' '}
              <a href={`mailto:${brand.contact.email}`}>{brand.contact.email}</a>.
            </p>
          </article>
        </div>
      </main>
      <MarketingFooter />
    </div>
  );
}
