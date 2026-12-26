import { useNavigate } from '@tanstack/react-router';
import { ArrowUpIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import { openLoginModal } from '@/routes/login';
import { normalizeSiteDomain } from '@/ui/sites';
import { useSession } from '@/ui/use-session';

const defaultWebsiteSample = 'yourwebsite.com';
const websiteSamples = [
  'yourwebsite.com',
  'app.example.com',
  'product.io',
  'yourcompany.co',
  'mycoolapp.com',
] as const;

type PromptInputProps = {
  className?: string;
  error: string;
  onChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  value: string;
  typedPlaceholder: string;
  ariaHidden?: boolean;
};

function WebsitePrompt({
  className,
  error,
  onChange,
  onSubmit,
  value,
  typedPlaceholder,
  ariaHidden = false,
}: PromptInputProps) {
  return (
    <form
      aria-hidden={ariaHidden}
      className={`mkt-cta-input ${className ?? ''}`}
      onSubmit={onSubmit}
    >
      <label className="mkt-cta-input-control">
        <span className="visually-hidden">Website URL</span>
        {!value && (
          <span className="mkt-cta-typewriter" aria-hidden="true">
            {typedPlaceholder}
            <i />
          </span>
        )}
        <input
          aria-invalid={Boolean(error) || undefined}
          inputMode="url"
          name="website"
          onChange={(event) => onChange(event.target.value)}
          placeholder=""
          tabIndex={ariaHidden ? -1 : undefined}
          type="text"
          value={value}
        />
      </label>
      <button
        aria-label="Start with this product"
        tabIndex={ariaHidden ? -1 : undefined}
        type="submit"
      >
        <ArrowUpIcon aria-hidden="true" weight="regular" />
      </button>
      {error && !ariaHidden && (
        <p className="mkt-cta-input-error" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

function useWebsitePromptState() {
  const navigate = useNavigate();
  const { status } = useSession({ optional: true });
  const [website, setWebsite] = useState('');
  const [typedPlaceholder, setTypedPlaceholder] = useState(defaultWebsiteSample);
  const [error, setError] = useState('');

  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || website) {
      setTypedPlaceholder(defaultWebsiteSample);
      return;
    }

    let sampleIndex = 0;
    let characterIndex = 0;
    let deleting = false;
    let timeoutId = 0;

    const tick = () => {
      const sample = websiteSamples[sampleIndex] ?? defaultWebsiteSample;
      characterIndex += deleting ? -1 : 1;
      setTypedPlaceholder(sample.slice(0, characterIndex));

      if (!deleting && characterIndex === sample.length) {
        deleting = true;
        timeoutId = window.setTimeout(tick, 1_250);
        return;
      }

      if (deleting && characterIndex === 0) {
        deleting = false;
        sampleIndex = (sampleIndex + 1) % websiteSamples.length;
        timeoutId = window.setTimeout(tick, 280);
        return;
      }

      timeoutId = window.setTimeout(tick, deleting ? 38 : 72);
    };

    timeoutId = window.setTimeout(tick, 420);
    return () => window.clearTimeout(timeoutId);
  }, [website]);

  const handleChange = (value: string) => {
    setWebsite(value);
    if (error) setError('');
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const domain = normalizeSiteDomain(website);

    if (!domain) {
      setError('Enter a valid product website, such as yourproduct.com.');
      return;
    }

    setError('');
    if (status === 'authed') {
      void navigate({
        to: '/onboarding',
        search: {
          website: domain,
          audit: true,
          restart: undefined,
          site: undefined,
          preview: undefined,
          plan: undefined,
        },
      });
      return;
    }

    const returnTo = `/onboarding?website=${encodeURIComponent(domain)}&audit=1`;
    if (openLoginModal({ returnTo })) {
      return;
    }
    void navigate({
      to: '/login',
      search: {
        email: undefined,
        invite: undefined,
        inviteOnly: undefined,
        orgInvite: undefined,
        returnTo,
      },
    });
  };

  return {
    website,
    typedPlaceholder,
    error,
    handleChange,
    handleSubmit,
  };
}

export function HeroWebsitePrompt() {
  const { website, typedPlaceholder, error, handleChange, handleSubmit } = useWebsitePromptState();

  return (
    <div className="mkt-hero-prompt-wrap mkt-anim mkt-anim-2">
      <WebsitePrompt
        className="mkt-hero-cta-input"
        error={error}
        onChange={handleChange}
        onSubmit={handleSubmit}
        typedPlaceholder={typedPlaceholder}
        value={website}
      />
      <p className="mkt-hero-prompt-note">
        Open-source AGPL-3.0 · Works with Claude Code, Codex &amp; OpenCode · No credit card
        required
      </p>
    </div>
  );
}

export function GetStartedSection({
  allowFloating = false,
  initiallyVisible = false,
  title = 'Connect your first product in under two minutes.',
}: {
  allowFloating?: boolean;
  initiallyVisible?: boolean;
  title?: string;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const { website, typedPlaceholder, error, handleChange, handleSubmit } = useWebsitePromptState();
  const [scrollState, setScrollState] = useState({
    docked: initiallyVisible || !allowFloating,
    floatingVisible: false,
  });

  useEffect(() => {
    if (
      !allowFloating ||
      initiallyVisible ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    ) {
      setScrollState({ docked: true, floatingVisible: false });
      return;
    }

    let frameId = 0;

    const updateScrollState = () => {
      frameId = 0;
      const section = sectionRef.current;
      if (!section) return;

      const viewportHeight = window.innerHeight;
      const sectionRect = section.getBoundingClientRect();
      const heroRect = document.querySelector('.mkt-hero-region')?.getBoundingClientRect();
      const heroHasLeft = heroRect
        ? heroRect.bottom < Math.min(96, viewportHeight * 0.16)
        : window.scrollY > 420;
      const docked =
        sectionRect.top <= viewportHeight * 0.58 && sectionRect.bottom >= viewportHeight * 0.16;
      const floatingVisible = heroHasLeft && !docked && sectionRect.top > viewportHeight * 0.48;

      setScrollState((previous) =>
        previous.docked === docked && previous.floatingVisible === floatingVisible
          ? previous
          : { docked, floatingVisible },
      );
    };

    const scheduleUpdate = () => {
      if (frameId) return;
      frameId = window.requestAnimationFrame(updateScrollState);
    };

    updateScrollState();
    window.addEventListener('scroll', scheduleUpdate, { passive: true });
    window.addEventListener('resize', scheduleUpdate);

    return () => {
      if (frameId) window.cancelAnimationFrame(frameId);
      window.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', scheduleUpdate);
    };
  }, [allowFloating, initiallyVisible]);

  return (
    <section className="mkt-get-started" ref={sectionRef}>
      <div className="mkt-get-started-inner">
        <div className={`mkt-cta-dock${scrollState.docked ? ' is-docked' : ''}`}>
          <div className="mkt-cta-scene-field" aria-hidden="true" />
          <div className="mkt-cta-dock-content">
            <h2>{title}</h2>
            <WebsitePrompt
              ariaHidden={!scrollState.docked}
              className="mkt-cta-card-input"
              error={error}
              onChange={handleChange}
              onSubmit={handleSubmit}
              typedPlaceholder={typedPlaceholder}
              value={website}
            />
          </div>
        </div>
      </div>

      {allowFloating ? (
        <WebsitePrompt
          ariaHidden={!scrollState.floatingVisible}
          className={`mkt-cta-floating-input${scrollState.floatingVisible ? ' is-visible' : ''}${scrollState.docked ? ' is-docked' : ''}`}
          error={error}
          onChange={handleChange}
          onSubmit={handleSubmit}
          typedPlaceholder={typedPlaceholder}
          value={website}
        />
      ) : null}
    </section>
  );
}
