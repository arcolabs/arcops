import { DomainLogo } from '@/ui/domain-logo';

export function SiteMark({
  name,
  domain = '',
  logoUrl = null,
  size = 'medium',
  className = '',
}: {
  name: string;
  domain?: string;
  logoUrl?: string | null;
  size?: 'small' | 'medium' | 'large';
  className?: string;
}) {
  const initial = name.trim().slice(0, 1).toUpperCase() || 'S';
  const pixels = size === 'small' ? 24 : size === 'large' ? 38 : 30;
  return (
    <span
      className={`site-mark site-mark-${size}${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <DomainLogo domain={domain} logoUrl={logoUrl} size={pixels} fallback={initial} />
    </span>
  );
}

export function PortfolioMark({
  size = 'medium',
  className = '',
}: {
  size?: 'small' | 'medium' | 'large';
  className?: string;
} = {}) {
  return (
    <span
      className={`site-mark site-mark-${size} portfolio-mark${className ? ` ${className}` : ''}`}
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16" fill="none">
        <rect x="2.25" y="2.25" width="4.5" height="4.5" rx="1" />
        <rect x="9.25" y="2.25" width="4.5" height="4.5" rx="1" />
        <rect x="2.25" y="9.25" width="4.5" height="4.5" rx="1" />
        <rect x="9.25" y="9.25" width="4.5" height="4.5" rx="1" />
      </svg>
    </span>
  );
}
