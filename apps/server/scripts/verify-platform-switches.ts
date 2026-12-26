import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * verify:platform-switches — diff the documented expectation for every parked
 * subsystem against the live production control plane, and fail loudly on
 * divergence. Issue #292, option 2.
 *
 * Why this exists: `CALENDAR_SCHEDULED_START_ENABLED` was flipped in production
 * and nothing could say when, by whom, or from what to what. The docs claimed it
 * was enabled, and correcting them took two live-container readbacks because
 * there was no history to consult. `zeabur variable list --json` returns only
 * {key, serviceID, value} — no timestamp, no actor — so the platform environment
 * is the one control plane with no audit trail. This script does not add one; it
 * makes divergence *detectable*, which is the part that was missing.
 *
 * It reads the PUBLIC `/healthz/operations` endpoint rather than the raw
 * environment variables. That is deliberate and has two consequences worth
 * knowing before changing it:
 *
 *   1. No credentials are needed, so it can run in CI and on a schedule rather
 *      than only from an operator's authenticated shell.
 *   2. It asserts the app's own *effective* state, which already has the
 *      absent-vs-off semantics applied. Reading raw variables instead would
 *      reintroduce the trap recorded in #292: four of the eight switches are
 *      ABSENT from the service environment, and absent means disabled for a
 *      `=== '1'` predicate but enabled for a `!== '0'` one. A manifest storing
 *      bare expected strings would misread all four.
 *
 * The manifest still records the predicate default, because that is what makes
 * the expected effective state legible to a human reading the diff, and what a
 * future env-based check would need to derive the same value.
 *
 * Exit codes: 0 in agreement, 1 on any divergence, 2 on a usage or fetch
 * failure. A fetch failure is NOT a pass — an unreachable control plane is
 * exactly when the check matters most, so it fails closed.
 */

type Predicate = "=== '1'" | "!== '0'";

interface SwitchExpectation {
  /** The operational-health component name, as reported by /healthz/operations. */
  readonly component: string;
  /** The environment variable that arms it. */
  readonly envVar: string;
  /** The exact predicate from src/server/cron.ts. Defaults are asymmetric. */
  readonly predicate: Predicate;
  /** true when the predicate enables on a present '1'; false when it disables only on '0'. */
  readonly defaultOn: boolean;
  /** The state /healthz/operations must report. */
  readonly expectedState: 'ok' | 'disabled';
  /** Only meaningful when expectedState is 'disabled'. */
  readonly expectedDisabledCode?: string;
  /** Why it is parked, and who ruled on it. Shown in the report on divergence. */
  readonly rationale: string;
}

interface Manifest {
  readonly schemaVersion: 1;
  readonly updatedAt: string;
  readonly target: string;
  readonly switches: readonly SwitchExpectation[];
}

const manifestPath = fileURLToPath(new URL('../platform-switches.json', import.meta.url));

let manifest: Manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest;
} catch (error) {
  console.error(
    `verify:platform-switches: cannot read manifest at ${manifestPath}: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  process.exit(2);
}

const base = process.argv[2] ?? manifest.target;
const url = `${base.replace(/\/+$/, '')}/healthz/operations`;

interface Component {
  readonly name: string;
  readonly state: string;
  readonly disabledCode: string | null;
  readonly lastSuccessAt: string | null;
  readonly consecutiveFailures: number;
}

let components: readonly Component[];
try {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    console.error(`verify:platform-switches: ${url} returned HTTP ${response.status}`);
    process.exit(2);
  }
  const payload = (await response.json()) as unknown;
  // `Array.isArray` does not narrow a `readonly T[]`, so discriminate on the
  // object shape instead. The endpoint returns {status, components} today;
  // accepting a bare array too keeps this working if the envelope ever changes.
  components = Array.isArray(payload)
    ? (payload as readonly Component[])
    : (((payload as { components?: readonly Component[] })?.components ??
        []) as readonly Component[]);
  if (components.length === 0) {
    console.error(
      `verify:platform-switches: ${url} reported no components; refusing to treat that as agreement`,
    );
    process.exit(2);
  }
} catch (error) {
  console.error(
    `verify:platform-switches: cannot reach ${url}: ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  console.error('  An unreachable control plane fails closed rather than passing.');
  process.exit(2);
}

const byName = new Map(components.map((c) => [c.name, c]));

interface Result {
  readonly component: string;
  readonly envVar: string;
  readonly predicate: Predicate;
  readonly defaultOn: boolean;
  readonly expected: string;
  readonly observed: string | null;
  readonly agree: boolean;
  readonly note: string;
}

const results: Result[] = [];
const missingComponents: string[] = [];

for (const expectation of manifest.switches) {
  const component = byName.get(expectation.component);
  if (!component) {
    missingComponents.push(expectation.component);
    results.push({
      component: expectation.component,
      envVar: expectation.envVar,
      predicate: expectation.predicate,
      defaultOn: expectation.defaultOn,
      expected: expectation.expectedState,
      observed: null,
      agree: false,
      note: `component absent from ${url}`,
    });
    continue;
  }

  // Cross-check the recorded default against the reported disabled code. A
  // default-on switch should never report kill_switch while its variable is
  // absent, and vice versa; if it does, the manifest has drifted from cron.ts.
  const expected =
    expectation.expectedState === 'disabled'
      ? `disabled${expectation.expectedDisabledCode ? `/${expectation.expectedDisabledCode}` : ''}`
      : expectation.expectedState;
  const observed = component.disabledCode
    ? `${component.state}/${component.disabledCode}`
    : component.state;

  const stateAgrees = component.state === expectation.expectedState;
  const codeAgrees =
    expectation.expectedDisabledCode === undefined ||
    component.disabledCode === expectation.expectedDisabledCode;

  results.push({
    component: expectation.component,
    envVar: expectation.envVar,
    predicate: expectation.predicate,
    defaultOn: expectation.defaultOn,
    expected,
    observed,
    agree: stateAgrees && codeAgrees,
    note:
      stateAgrees && codeAgrees
        ? expectation.rationale
        : `DIVERGED — recorded rationale was: ${expectation.rationale}`,
  });
}

// Coverage in the direction that matters: a component the live control plane
// reports as PARKED but the manifest does not know about is a subsystem nobody
// has decided on. That is the failure mode #292 is about.
//
// This deliberately does not require the manifest to list every component.
// /healthz/operations reports 23 of them and only 8 are armed by an environment
// variable; the rest are unconditional jobs or best-effort sinks. Demanding an
// entry for each would make the manifest a copy of cron.ts, which is the
// single-source-of-truth violation the manifest exists to avoid.
const knownComponents = new Set(manifest.switches.map((s) => s.component));
const unlistedDisabled = components.filter(
  (c) => c.state === 'disabled' && !knownComponents.has(c.name),
);

const diverged = results.filter((r) => !r.agree);

const report = {
  schema_version: 1,
  checked_at: new Date().toISOString(),
  target: base,
  manifest_updated_at: manifest.updatedAt,
  switches_checked: results.length,
  components_reported: components.length,
  agreed: results.length - diverged.length,
  diverged: diverged.length,
  divergences: diverged.map((r) => ({
    component: r.component,
    env_var: r.envVar,
    predicate: r.predicate,
    expected: r.expected,
    observed: r.observed,
    note: r.note,
  })),
  missing_components: missingComponents,
  unlisted_disabled_components: unlistedDisabled.map((c) => ({
    component: c.name,
    state: c.state,
    disabled_code: c.disabledCode,
  })),
  detail: results,
};

console.log(JSON.stringify(report, null, 2));

process.exitCode = diverged.length > 0 || unlistedDisabled.length > 0 ? 1 : 0;
