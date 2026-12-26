import { useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  ArrowRightIcon as FiArrowRight,
  ClockIcon as FiClock,
  DesktopIcon as FiMonitor,
  MapPinIcon as FiMapPin,
  XIcon as FiX,
} from '@phosphor-icons/react';

import { CountryFlag } from '@/ui/country-flag';
import { DashboardError } from '@/ui/dashboard';
import { formatCount, formatMoneyCents } from '@/ui/format';
import { visitorJourneyQueryOptions } from '@/ui/query-options';
import { TechIcon } from '@/ui/semantic-icon';
import { duration } from './shared';

export function VisitorJourneyDrawer({
  workspaceId,
  siteId,
  visitorId,
  conversionId,
  includeRevenue = true,
  onClose,
}: {
  workspaceId: string;
  siteId: number;
  visitorId: string;
  conversionId?: number;
  includeRevenue?: boolean;
  onClose: () => void;
}) {
  const journey = useQuery(
    visitorJourneyQueryOptions(workspaceId, siteId, visitorId, conversionId),
  );

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [onClose]);

  return (
    <div
      className="journey-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.currentTarget === event.target) onClose();
      }}
    >
      <aside
        className="journey-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="journey-title"
      >
        <header className="journey-drawer-head">
          <div>
            {/* The same drawer is opened from Revenue (a payment) and from the
                live list (a visitor who may never pay), so it names what it can
                actually show rather than assuming a conversion. */}
            <small>{journey.data?.conversion ? 'Conversion journey' : 'Visitor journey'}</small>
            <h2 id="journey-title">
              {journey.data?.conversion?.stripe_customer_email || 'Anonymous visitor'}
            </h2>
          </div>
          <button type="button" aria-label="Close visitor journey" onClick={onClose}>
            <FiX aria-hidden="true" />
          </button>
        </header>

        {journey.isPending ? (
          <div className="state">Loading the complete visitor timeline…</div>
        ) : journey.isError ? (
          <DashboardError
            title="Journey is unavailable"
            error={journey.error}
            onRetry={() => void journey.refetch()}
          />
        ) : (
          <div className="journey-drawer-body">
            <div className="journey-summary">
              {includeRevenue && (
                <div>
                  <small>Payment</small>
                  <strong>
                    {journey.data.conversion
                      ? formatMoneyCents(journey.data.conversion.amount)
                      : 'No conversion'}
                  </strong>
                </div>
              )}
              {includeRevenue && (
                <div>
                  <small>Time to convert</small>
                  <strong>
                    {journey.data.timeToComplete == null
                      ? 'Not available'
                      : duration(journey.data.timeToComplete)}
                  </strong>
                </div>
              )}
              <div>
                <small>Sessions</small>
                <strong>{formatCount(journey.data.visitor.totalSessions)}</strong>
              </div>
              <div>
                <small>Pageviews</small>
                <strong>{formatCount(journey.data.visitor.totalPageViews)}</strong>
              </div>
            </div>

            <div className="journey-timeline">
              {journey.data.sessions.map((session, index) => {
                const steps = [
                  ...session.pageViews.map((page) => ({
                    kind: 'pageview' as const,
                    key: `pv-${page.id}`,
                    label: page.pathname,
                    timestamp: page.timestamp,
                  })),
                  ...(session.events ?? []).map((ev) => ({
                    kind: 'event' as const,
                    key: `ev-${ev.id}`,
                    label: ev.name,
                    timestamp: ev.timestamp,
                  })),
                ].sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

                return (
                  <section className="journey-session" key={session.id}>
                    <div className="journey-session-marker">{index + 1}</div>
                    <div className="journey-session-content">
                      <header>
                        <strong>Session {index + 1}</strong>
                        <time>{new Date(session.started_at).toLocaleString()}</time>
                      </header>
                      <div className="journey-context">
                        <span>
                          <CountryFlag code={session.country} />
                          {[session.city, countryName(session.country)]
                            .filter(Boolean)
                            .join(', ') || 'Unknown location'}
                        </span>
                        <span>
                          <TechIcon type="device" name={session.device_type} />
                          {session.device_type || 'Unknown device'}
                        </span>
                        <span>
                          <TechIcon type="browser" name={session.browser} />
                          {session.browser || 'Unknown browser'}
                        </span>
                        <span>
                          <FiClock aria-hidden="true" />
                          {duration(session.duration || 0)}
                        </span>
                      </div>
                      <div className="journey-path">
                        {steps.map((step, stepIndex) => (
                          <div key={step.key}>
                            {stepIndex > 0 && <FiArrowRight aria-hidden="true" />}
                            <span
                              style={
                                step.kind === 'event'
                                  ? {
                                      padding: '1px 7px',
                                      borderRadius: 6,
                                      background: 'oklch(95% 0.04 260)',
                                      color: 'oklch(36% 0.14 260)',
                                      fontWeight: 600,
                                    }
                                  : undefined
                              }
                            >
                              {step.kind === 'event' ? `⚡ ${step.label}` : step.label}
                            </span>
                            <time>
                              {new Date(step.timestamp).toLocaleTimeString([], {
                                hour: '2-digit',
                                minute: '2-digit',
                              })}
                            </time>
                          </div>
                        ))}
                        {steps.length === 0 && (
                          <span className="journey-empty">
                            No page-level events were retained for this session.
                          </span>
                        )}
                      </div>
                    </div>
                  </section>
                );
              })}
            </div>

            {journey.data.sessions.length === 0 && (
              <div className="state">
                <FiMapPin aria-hidden="true" /> No tracked sessions are linked to this payment.
              </div>
            )}
            {journey.data.sessions.length > 0 && (
              <div className="journey-footer">
                <FiMonitor aria-hidden="true" />
                First seen {formatDate(journey.data.visitor.firstVisit)} · Last active{' '}
                {formatDate(journey.data.visitor.lastVisit)}
              </div>
            )}
          </div>
        )}
      </aside>
    </div>
  );
}

function countryName(value: string | null): string {
  if (!value) return '';
  if (!/^[a-z]{2}$/i.test(value)) return value;
  try {
    return new Intl.DisplayNames(['en'], { type: 'region' }).of(value.toUpperCase()) || value;
  } catch {
    return value;
  }
}

function formatDate(value: string | null): string {
  return value ? new Date(value).toLocaleString() : 'unknown';
}
