import {
  BroadcastIcon as FiRadio,
  CompassIcon as FiCompass,
  DesktopIcon as FiMonitor,
  DeviceMobileIcon as FiSmartphone,
  DeviceTabletIcon as FiTablet,
  GlobeIcon as FiGlobe,
} from '@phosphor-icons/react';

import { DomainLogo } from '@/ui/domain-logo';

const CHANNEL_DOMAINS: Record<string, string> = {
  google: 'google.com',
  bing: 'bing.com',
  yandex: 'yandex.com',
  yahoo: 'yahoo.com',
  duckduckgo: 'duckduckgo.com',
  facebook: 'facebook.com',
  instagram: 'instagram.com',
  x: 'x.com',
  twitter: 'x.com',
  linkedin: 'linkedin.com',
  reddit: 'reddit.com',
  youtube: 'youtube.com',
  github: 'github.com',
  producthunt: 'producthunt.com',
  'product hunt': 'producthunt.com',
};

export function ChannelIcon({ name }: { name: string | null | undefined }) {
  const normalized = name?.trim().toLowerCase() || '';
  if (!normalized || normalized === 'direct' || normalized === '(direct)') {
    return <FiRadio className="semantic-icon" aria-hidden="true" />;
  }
  const domain = resolveDomain(normalized);
  return domain ? (
    <DomainLogo
      domain={domain}
      size={16}
      className="semantic-favicon"
      fallback={<FiGlobe className="semantic-icon" aria-hidden="true" />}
    />
  ) : (
    <FiGlobe className="semantic-icon" aria-hidden="true" />
  );
}

export function TechIcon({
  type,
  name,
}: {
  type: 'browser' | 'os' | 'device';
  name: string | null | undefined;
}) {
  const normalized = name?.toLowerCase() || '';
  if (type === 'device') {
    if (normalized.includes('mobile') || normalized.includes('phone')) {
      return <FiSmartphone className="semantic-icon" aria-hidden="true" />;
    }
    if (normalized.includes('tablet') || normalized.includes('ipad')) {
      return <FiTablet className="semantic-icon" aria-hidden="true" />;
    }
    return <FiMonitor className="semantic-icon" aria-hidden="true" />;
  }
  if (type === 'browser') {
    return <FiCompass className="semantic-icon" aria-hidden="true" />;
  }
  return <FiMonitor className="semantic-icon" aria-hidden="true" />;
}

function resolveDomain(value: string): string | null {
  if (CHANNEL_DOMAINS[value]) return CHANNEL_DOMAINS[value];
  try {
    if (value.startsWith('http')) return new URL(value).hostname;
  } catch {
    return null;
  }
  return value.includes('.') ? value.replace(/^www\./, '') : null;
}
