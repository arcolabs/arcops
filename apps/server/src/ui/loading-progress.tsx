import { useRouterState } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

type ProgressPhase = 'idle' | 'running' | 'complete';

const SHOW_DELAY_MS = 300;
const COMPLETE_HOLD_MS = 180;

export function LoadingProgress() {
  const routePending = useRouterState({
    select: (state) => state.status === 'pending',
  });
  // The progress bar is the route/shell loader indicator only. Page-level
  // loading is owned by each view's own skeleton (`isPending`), so the two
  // never stack into redundant loading layers on the dashboard.
  const pending = routePending;
  const [phase, setPhase] = useState<ProgressPhase>('idle');

  useEffect(() => {
    if (pending) {
      if (phase === 'idle') {
        const showTimer = window.setTimeout(() => setPhase('running'), SHOW_DELAY_MS);
        return () => window.clearTimeout(showTimer);
      }

      if (phase === 'complete') setPhase('running');
      return;
    }

    if (phase === 'running') {
      setPhase('complete');
      return;
    }

    if (phase === 'complete') {
      const hideTimer = window.setTimeout(() => setPhase('idle'), COMPLETE_HOLD_MS);
      return () => window.clearTimeout(hideTimer);
    }
  }, [pending, phase]);

  return (
    <div className="arcops-global-progress" data-phase={phase} aria-hidden="true">
      <div className="arcops-global-progress-bar" />
    </div>
  );
}
