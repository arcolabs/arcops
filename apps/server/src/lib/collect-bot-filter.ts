const AUTOMATED_UA_RE =
  /bot|crawler|spider|crawling|headlesschrome|playwright|puppeteer|selenium|phantomjs|slimerjs|lighthouse|pagespeed|gtmetrix|pingdom|uptime|urlscan|censys|zgrab|netcraft|virustotal|datadog|checkly/i;

const KNOWN_SCANNER_BROWSER_VERSIONS = new Set(['117.0.5938.132']);

const UTM_FIELDS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'] as const;

export interface CollectBotFilterInput {
  rawUa: string;
  data: Record<string, unknown>;
  browser: { name?: string; version?: string };
  os: { name?: string; version?: string };
  device: { type?: string };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseLeadingMajor(version: string | undefined): number | null {
  if (!version) return null;
  const match = /^(\d+)/.exec(version.trim());
  if (!match) return null;
  const major = Number.parseInt(match[1], 10);
  return Number.isFinite(major) ? major : null;
}

function hasUtmAttribution(data: Record<string, unknown>): boolean {
  for (const field of UTM_FIELDS) {
    const val = data[field];
    if (typeof val === 'string' && val.trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * Silently identify high-confidence automated/headless scanner traffic for
 * analytics collection (`/api/collect` drops matching rows with HTTP 200).
 * Does not affect origin site HTML/API delivery to AI or browser agents.
 */
export function isAutomatedCollectTraffic({
  rawUa,
  data,
  browser,
}: CollectBotFilterInput): boolean {
  // 1. Explicit crawler/headless/monitoring User-Agents across all collect types.
  if (rawUa && AUTOMATED_UA_RE.test(rawUa)) {
    return true;
  }

  // 2. Preserve non-pageview telemetry (identify/event/ping) and any UTM-tagged
  //    campaign attribution from heuristic drops.
  if (data.type !== 'pageview') {
    return false;
  }
  if (hasUtmAttribution(data)) {
    return false;
  }

  // 3. Client headless hint emitted by t.js (zero outer window or empty languages).
  if (data.hd === 1 || data.hd === true) {
    return true;
  }

  // 4. Impossible / classic headless screen geometry.
  const screenWidth = data.screen_width;
  const screenHeight = data.screen_height;
  if (isFiniteNumber(screenWidth) && isFiniteNumber(screenHeight)) {
    if (screenWidth <= 0 || screenHeight <= 0) {
      return true;
    }
    if (screenWidth === screenHeight) {
      return true;
    }
    if (screenWidth === 800 && screenHeight === 600) {
      return true;
    }
  }

  // 5. Known security scanner exact Chrome build (e.g. Palo Alto URL scanner).
  if (browser.version && KNOWN_SCANNER_BROWSER_VERSIONS.has(browser.version.trim())) {
    return true;
  }

  // 6. Ancient / synthetic browser versions observed in scraper fleets.
  const major = parseLeadingMajor(browser.version);
  if (major !== null) {
    const name = browser.name ?? '';
    if ((name === 'Chrome' || name === 'Mobile Chrome') && major < 80) {
      return true;
    }
    if ((name === 'Firefox' || name === 'Mobile Firefox') && major < 60) {
      return true;
    }
    if (name === 'WeChat' && major < 8 && isFiniteNumber(screenWidth) && screenWidth >= 1024) {
      return true;
    }
  }

  return false;
}
