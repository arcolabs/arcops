import { useEffect, useState } from 'react';
import { Button } from '@cloudflare/kumo/components/button';
import { Dialog } from '@cloudflare/kumo/components/dialog';
import { XIcon } from '@phosphor-icons/react';

import type { AuthorityPlacement } from '@/ui/query-options';
import './authority-placement-dialog.css';

export type PlacementStatusOption =
  | 'planned'
  | 'submitted'
  | 'needs_verification'
  | 'live'
  | 'lost'
  | 'rejected';

export type PlacementFormSubmitPayload = {
  kind: AuthorityPlacement['kind'];
  sourceDomain: string;
  title: string;
  listingUrl: string | null;
  status: PlacementStatusOption;
  linkRel: AuthorityPlacement['linkRel'];
  costCents: number | null;
  badgeRequired: boolean;
  followUpAt: string | null;
  notes: string | null;
};

function parseDollarInputToCents(raw: string): number | null | 'invalid' {
  const trimmed = raw.trim().replace(/^\$/, '');
  if (!trimmed) return null;
  if (!/^\d{1,6}(?:\.\d{1,2})?$/.test(trimmed)) return 'invalid';
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100_000) return 'invalid';
  return Math.round(parsed * 100);
}

function toIsoFollowUp(dateStr: string): string | null {
  const trimmed = dateStr.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed}T09:00:00.000Z`;
  }
  const date = new Date(trimmed);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function AuthorityPlacementDialog({
  open,
  pending,
  error,
  onOpenChange,
  onSubmit,
}: {
  open: boolean;
  pending: boolean;
  error: string | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (payload: PlacementFormSubmitPayload) => void;
}) {
  const [kind, setKind] = useState<AuthorityPlacement['kind']>('directory');
  const [sourceDomain, setSourceDomain] = useState('');
  const [title, setTitle] = useState('');
  const [listingUrl, setListingUrl] = useState('');
  const [status, setStatus] = useState<PlacementStatusOption>('submitted');
  const [linkRel, setLinkRel] = useState<AuthorityPlacement['linkRel']>('unknown');
  const [costUsd, setCostUsd] = useState('');
  const [badgeRequired, setBadgeRequired] = useState(false);
  const [followUpDate, setFollowUpDate] = useState('');
  const [notes, setNotes] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setKind('directory');
    setSourceDomain('');
    setTitle('');
    setListingUrl('');
    setStatus('submitted');
    setLinkRel('unknown');
    setCostUsd('');
    setBadgeRequired(false);
    setFollowUpDate('');
    setNotes('');
    setValidationError(null);
  }, [open]);

  const handleSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const cleanedDomain = sourceDomain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/[/?#].*$/, '');
    if (!cleanedDomain) {
      setValidationError('Source domain is required.');
      return;
    }
    const cleanedTitle = title.trim() || cleanedDomain;
    const cleanedUrl = listingUrl.trim();
    if (cleanedUrl && !/^https?:\/\//i.test(cleanedUrl)) {
      setValidationError('Listing URL must start with http:// or https://.');
      return;
    }
    const costCents = parseDollarInputToCents(costUsd);
    if (costCents === 'invalid') {
      setValidationError('Cost must be a valid USD amount (for example, 19 or 19.00).');
      return;
    }
    setValidationError(null);
    onSubmit({
      kind,
      sourceDomain: cleanedDomain,
      title: cleanedTitle,
      listingUrl: cleanedUrl || null,
      status,
      linkRel,
      costCents,
      badgeRequired,
      followUpAt: toIsoFollowUp(followUpDate),
      notes: notes.trim() || null,
    });
  };

  const displayError = validationError ?? error;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!pending) onOpenChange(nextOpen);
      }}
    >
      <Dialog className="arcops-settings-dialog bing-submission-dialog" size="base">
        <header className="arcops-settings-dialog-header">
          <Dialog.Title>Log placement</Dialog.Title>
          <Button
            variant="ghost"
            shape="square"
            size="sm"
            icon={XIcon}
            type="button"
            aria-label="Close dialog"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          />
        </header>
        <div className="arcops-settings-dialog-body">
          <form className="arcops-authority-dialog-form" onSubmit={handleSubmit}>
            <div className="arcops-authority-dialog-grid">
              <label className="arcops-authority-dialog-field" htmlFor="placement-kind">
                <span>Kind</span>
                <select
                  id="placement-kind"
                  className="input"
                  value={kind}
                  disabled={pending}
                  onChange={(event) => setKind(event.target.value as AuthorityPlacement['kind'])}
                >
                  <option value="directory">Directory</option>
                  <option value="registry">Registry</option>
                  <option value="article">Article</option>
                </select>
              </label>

              <label className="arcops-authority-dialog-field" htmlFor="placement-status">
                <span>Status</span>
                <select
                  id="placement-status"
                  className="input"
                  value={status}
                  disabled={pending}
                  onChange={(event) => setStatus(event.target.value as PlacementStatusOption)}
                >
                  <option value="planned">Planned</option>
                  <option value="submitted">Submitted</option>
                  <option value="needs_verification">Needs verification</option>
                  <option value="live">Live</option>
                  <option value="lost">Lost</option>
                  <option value="rejected">Rejected</option>
                </select>
              </label>
            </div>

            <div className="arcops-authority-dialog-grid">
              <label className="arcops-authority-dialog-field" htmlFor="placement-domain">
                <span>Source domain</span>
                <input
                  id="placement-domain"
                  className="input"
                  type="text"
                  required
                  placeholder="saashub.com"
                  value={sourceDomain}
                  disabled={pending}
                  onChange={(event) => setSourceDomain(event.target.value)}
                />
              </label>

              <label className="arcops-authority-dialog-field" htmlFor="placement-title">
                <span>Title</span>
                <input
                  id="placement-title"
                  className="input"
                  type="text"
                  placeholder="SaaSHub"
                  value={title}
                  disabled={pending}
                  onChange={(event) => setTitle(event.target.value)}
                />
              </label>
            </div>

            <label className="arcops-authority-dialog-field" htmlFor="placement-url">
              <span>Listing URL</span>
              <input
                id="placement-url"
                className="input"
                type="url"
                placeholder="https://www.saashub.com/your-product"
                value={listingUrl}
                disabled={pending}
                onChange={(event) => setListingUrl(event.target.value)}
              />
            </label>

            <div className="arcops-authority-dialog-grid">
              <label className="arcops-authority-dialog-field" htmlFor="placement-rel">
                <span>Link rel</span>
                <select
                  id="placement-rel"
                  className="input"
                  value={linkRel}
                  disabled={pending}
                  onChange={(event) =>
                    setLinkRel(event.target.value as AuthorityPlacement['linkRel'])
                  }
                >
                  <option value="unknown">Unknown</option>
                  <option value="dofollow">Dofollow</option>
                  <option value="nofollow">Nofollow</option>
                </select>
              </label>

              <label className="arcops-authority-dialog-field" htmlFor="placement-cost">
                <span>Cost (USD)</span>
                <input
                  id="placement-cost"
                  className="input"
                  type="text"
                  inputMode="decimal"
                  placeholder="0 or 19.00"
                  value={costUsd}
                  disabled={pending}
                  onChange={(event) => setCostUsd(event.target.value)}
                />
              </label>
            </div>

            <div className="arcops-authority-dialog-grid">
              <label className="arcops-authority-dialog-field" htmlFor="placement-followup">
                <span>Follow-up date</span>
                <input
                  id="placement-followup"
                  className="input"
                  type="date"
                  value={followUpDate}
                  disabled={pending}
                  onChange={(event) => setFollowUpDate(event.target.value)}
                />
              </label>

              <label className="arcops-authority-dialog-checkbox" htmlFor="placement-badge">
                <input
                  id="placement-badge"
                  type="checkbox"
                  checked={badgeRequired}
                  disabled={pending}
                  onChange={(event) => setBadgeRequired(event.target.checked)}
                />
                <span>Reciprocal badge required</span>
              </label>
            </div>

            <label className="arcops-authority-dialog-field" htmlFor="placement-notes">
              <span>Notes</span>
              <textarea
                id="placement-notes"
                className="input arcops-authority-dialog-textarea"
                placeholder="Verification details, fee terms, or follow-up context"
                value={notes}
                disabled={pending}
                onChange={(event) => setNotes(event.target.value)}
              />
            </label>

            {displayError && (
              <div className="arcops-authority-dialog-error" role="alert">
                {displayError}
              </div>
            )}

            <div className="arcops-authority-dialog-actions">
              <Button
                variant="secondary"
                type="button"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button variant="primary" type="submit" loading={pending} disabled={pending}>
                Save placement
              </Button>
            </div>
          </form>
        </div>
      </Dialog>
    </Dialog.Root>
  );
}
