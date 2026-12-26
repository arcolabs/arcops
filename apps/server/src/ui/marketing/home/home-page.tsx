import { ClosingSection } from '@/ui/marketing/closing-section';
import { HomeStickyHeader, MarketingHeader } from '@/ui/marketing/header';

import { AsideReferenceSections } from './aside-reference-sections';
import { HeroSection } from './hero-section';

export function HomePage() {
  return (
    <div className="mkt-page mkt-page-home" data-hero-theme="mono">
      <MarketingHeader variant="home" />
      <main className="mkt-main">
        <HeroSection />
        <HomeStickyHeader />
        <AsideReferenceSections />
      </main>
      <ClosingSection allowFloating />
    </div>
  );
}
