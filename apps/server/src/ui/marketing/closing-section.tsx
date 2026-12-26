import { MarketingFooter } from '@/ui/marketing/footer';

import { GetStartedSection } from './get-started-section';

export function ClosingSection({
  allowFloating = false,
  initiallyVisible = false,
  title,
}: {
  allowFloating?: boolean;
  initiallyVisible?: boolean;
  title?: string;
}) {
  return (
    <>
      <GetStartedSection
        allowFloating={allowFloating}
        initiallyVisible={initiallyVisible}
        title={title}
      />
      <MarketingFooter />
    </>
  );
}
