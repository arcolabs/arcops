export type OperationalComponentKind = 'scheduled_job' | 'best_effort_sink' | 'request_boundary';
export type OperationalComponentState = 'unknown' | 'ok' | 'degraded' | 'disabled' | 'stale';
export type OperationalStatusCode =
  | 'job_failed'
  | 'partial_site_failure'
  | 'overlap_skipped'
  | 'slo_breach'
  | 'write_failed'
  | 'ledger_write_failed'
  | 'ledger_action_degraded'
  | 'platform_action_unrecorded'
  | 'handler_failed'
  | 'maintenance_mode'
  | 'migration_pending'
  | 'crypto_key_missing'
  | 'crypto_decrypt_failed'
  | 'autonomous_spend_not_authorized'
  | 'reasoning_anomaly_stop_active'
  | 'kill_switch';

export type OperationalComponentRegistration = {
  name: string;
  kind: OperationalComponentKind;
  expectedIntervalMs?: number;
};

type OperationalComponentRecord = OperationalComponentRegistration & {
  registeredAtMs: number;
  disabledCode: string | null;
  lastAttemptAtMs: number | null;
  lastSuccessAtMs: number | null;
  lastFailureAtMs: number | null;
  lastFailureCode: string | null;
  consecutiveFailures: number;
};

export type OperationalComponentSnapshot = {
  name: string;
  kind: OperationalComponentKind;
  state: OperationalComponentState;
  disabledCode: string | null;
  expectedIntervalSeconds: number | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastFailureAt: string | null;
  lastFailureCode: string | null;
  consecutiveFailures: number;
};

export type OperationalHealthSnapshot = {
  status: 'ok' | 'degraded';
  generatedAt: string;
  processStartedAt: string;
  components: OperationalComponentSnapshot[];
};

const MINIMUM_STALE_WINDOW_MS = 60_000;
const SAFE_CODE = /^[a-z0-9][a-z0-9:_-]{0,63}$/;

function safeCode(code: string): string {
  return SAFE_CODE.test(code) ? code : 'unspecified';
}

function iso(value: number | null): string | null {
  return value == null ? null : new Date(value).toISOString();
}

export class OperationalHealthRegistry {
  private readonly components = new Map<string, OperationalComponentRecord>();
  private readonly processStartedAtMs: number;

  constructor(private readonly now: () => number = Date.now) {
    this.processStartedAtMs = now();
  }

  register(input: OperationalComponentRegistration): void {
    const current = this.components.get(input.name);
    if (current) {
      current.kind = input.kind;
      current.expectedIntervalMs = input.expectedIntervalMs;
      return;
    }
    this.components.set(input.name, {
      ...input,
      registeredAtMs: this.now(),
      disabledCode: null,
      lastAttemptAtMs: null,
      lastSuccessAtMs: null,
      lastFailureAtMs: null,
      lastFailureCode: null,
      consecutiveFailures: 0,
    });
  }

  success(name: string): void {
    const component = this.requireComponent(name);
    const at = this.now();
    component.disabledCode = null;
    component.lastAttemptAtMs = at;
    component.lastSuccessAtMs = at;
    component.consecutiveFailures = 0;
  }

  failure(name: string, code: OperationalStatusCode): void {
    const component = this.requireComponent(name);
    const at = this.now();
    component.disabledCode = null;
    component.lastAttemptAtMs = at;
    component.lastFailureAtMs = at;
    component.lastFailureCode = safeCode(code);
    component.consecutiveFailures = Math.min(component.consecutiveFailures + 1, 1_000_000);
  }

  disabled(name: string, code: OperationalStatusCode): void {
    const component = this.requireComponent(name);
    component.disabledCode = safeCode(code);
  }

  snapshot(): OperationalHealthSnapshot {
    const now = this.now();
    const components = [...this.components.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((component): OperationalComponentSnapshot => {
        let state: OperationalComponentState = 'unknown';
        if (component.disabledCode) {
          state = 'disabled';
        } else if (component.consecutiveFailures > 0) {
          state = 'degraded';
        } else if (this.isStale(component, now)) {
          state = 'stale';
        } else if (component.lastSuccessAtMs != null) {
          state = 'ok';
        }
        return {
          name: component.name,
          kind: component.kind,
          state,
          disabledCode: component.disabledCode,
          expectedIntervalSeconds:
            component.expectedIntervalMs == null
              ? null
              : Math.round(component.expectedIntervalMs / 1000),
          lastAttemptAt: iso(component.lastAttemptAtMs),
          lastSuccessAt: iso(component.lastSuccessAtMs),
          lastFailureAt: iso(component.lastFailureAtMs),
          lastFailureCode: component.lastFailureCode,
          consecutiveFailures: component.consecutiveFailures,
        };
      });

    return {
      status: components.some(
        (component) => component.state === 'degraded' || component.state === 'stale',
      )
        ? 'degraded'
        : 'ok',
      generatedAt: new Date(now).toISOString(),
      processStartedAt: new Date(this.processStartedAtMs).toISOString(),
      components,
    };
  }

  private isStale(component: OperationalComponentRecord, now: number): boolean {
    if (component.kind !== 'scheduled_job' || component.expectedIntervalMs == null) return false;
    const staleWindow = Math.max(component.expectedIntervalMs * 2, MINIMUM_STALE_WINDOW_MS);
    return now - (component.lastAttemptAtMs ?? component.registeredAtMs) > staleWindow;
  }

  private requireComponent(name: string): OperationalComponentRecord {
    const component = this.components.get(name);
    if (!component) throw new Error(`operational_component_not_registered:${name}`);
    return component;
  }
}

const OPERATIONAL_HEALTH_KEY = Symbol.for('arcops.operational-health');
const processGlobals = globalThis as typeof globalThis & {
  [OPERATIONAL_HEALTH_KEY]?: OperationalHealthRegistry;
};

// Nitro may place API handlers and runtime plugins in different output chunks.
// Symbol.for + globalThis keeps one process-wide registry even when the module
// body is bundled more than once.
export const operationalHealth =
  processGlobals[OPERATIONAL_HEALTH_KEY] ??
  (processGlobals[OPERATIONAL_HEALTH_KEY] = new OperationalHealthRegistry());
