import { describe, expect, test } from 'bun:test';

import { Route as HomeRoute } from '@/routes/index';
import { Route as PricingRoute } from '@/routes/pricing';
import { Route as TermsRoute } from '@/routes/terms-of-service';
import { Route as PrivacyRoute } from '@/routes/privacy-policy';
import { Route as DpaRoute } from '@/routes/data-processing-addendum';

const cases = [
  ['/', HomeRoute, 'https://arcops.cc/'],
  ['/pricing', PricingRoute, 'https://arcops.cc/pricing'],
  ['/terms-of-service', TermsRoute, 'https://arcops.cc/terms-of-service'],
  ['/privacy-policy', PrivacyRoute, 'https://arcops.cc/privacy-policy'],
  ['/data-processing-addendum', DpaRoute, 'https://arcops.cc/data-processing-addendum'],
] as const;

describe('public route self-canonicals', () => {
  for (const [path, route, expected] of cases) {
    test(`${path} keeps exactly one clean absolute canonical for tracking-query visits`, async () => {
      const head = await route.options.head?.({
        location: { pathname: path, search: '?utm_source=email&gclid=tracking' },
      } as never);
      const canonicals = head?.links?.filter((link) => link?.rel === 'canonical') ?? [];

      expect(canonicals).toEqual([{ rel: 'canonical', href: expected }]);
      const href = canonicals[0]?.href;
      if (!href) throw new Error(`Missing canonical href for ${path}`);
      expect(new URL(href).search).toBe('');
    });
  }
});
