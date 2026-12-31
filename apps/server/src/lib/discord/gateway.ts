export const DEFAULT_DISCORD_GATEWAY_URL = 'wss://gateway.discord.gg/?v=10&encoding=json';

// GUILDS (1 << 0) | GUILD_MESSAGES (1 << 9) | MESSAGE_CONTENT (1 << 15)
export const DISCORD_GATEWAY_INTENTS = (1 << 0) | (1 << 9) | (1 << 15);

export const DISCORD_OP_DISPATCH = 0;
export const DISCORD_OP_HEARTBEAT = 1;
export const DISCORD_OP_IDENTIFY = 2;
export const DISCORD_OP_RESUME = 6;
export const DISCORD_OP_RECONNECT = 7;
export const DISCORD_OP_INVALID_SESSION = 9;
export const DISCORD_OP_HELLO = 10;
export const DISCORD_OP_HEARTBEAT_ACK = 11;

const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const NON_RESUMABLE_CLOSE_CODES = new Set([4007, 4009]);

export interface DiscordGatewayResumeState {
  sessionId: string | null;
  resumeUrl: string | null;
  lastSeq: number | null;
}

export interface DiscordWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (evt: any) => void): void;
}

export interface DiscordGatewayClientOptions {
  token: string;
  intents?: number;
  gatewayUrl?: string;
  initialState?: DiscordGatewayResumeState;
  wsFactory?: (url: string) => DiscordWebSocketLike;
  randomFn?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  onDispatch: (eventType: string, data: unknown, seq: number | null) => void | Promise<void>;
  onStateChange?: (state: DiscordGatewayResumeState) => void | Promise<void>;
  onFatalClose?: (code: number, reason: string) => void | Promise<void>;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

function normalizeResumeUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'wss:') return null;
    u.searchParams.set('v', '10');
    u.searchParams.set('encoding', 'json');
    return u.toString();
  } catch {
    return null;
  }
}

export class DiscordGatewayClient {
  private ws: DiscordWebSocketLike | null = null;
  private closedByCaller = false;
  private reconnectAttempts = 0;
  private sessionId: string | null;
  private resumeUrl: string | null;
  private receivedSeq: number | null;
  private ackedSeq: number | null;
  private activeEpoch = 0;
  private dispatchQueue: Promise<void> = Promise.resolve();
  private awaitHeartbeatAck = false;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private firstHeartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private invalidSessionTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly intents: number;
  private readonly defaultGatewayUrl: string;
  private readonly wsFactory: (url: string) => DiscordWebSocketLike;
  private readonly randomFn: () => number;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;

  constructor(private readonly opts: DiscordGatewayClientOptions) {
    this.intents = opts.intents ?? DISCORD_GATEWAY_INTENTS;
    this.defaultGatewayUrl = opts.gatewayUrl ?? DEFAULT_DISCORD_GATEWAY_URL;
    this.sessionId = opts.initialState?.sessionId ?? null;
    this.resumeUrl = normalizeResumeUrl(opts.initialState?.resumeUrl);
    this.receivedSeq = opts.initialState?.lastSeq ?? null;
    this.ackedSeq = opts.initialState?.lastSeq ?? null;
    this.wsFactory =
      opts.wsFactory ?? ((url: string) => new WebSocket(url) as unknown as DiscordWebSocketLike);
    this.randomFn = opts.randomFn ?? Math.random;
    this.setTimeoutFn = opts.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = opts.clearTimeoutFn ?? clearTimeout;
    this.setIntervalFn = opts.setIntervalFn ?? setInterval;
    this.clearIntervalFn = opts.clearIntervalFn ?? clearInterval;
  }

  getState(): DiscordGatewayResumeState {
    return {
      sessionId: this.sessionId,
      resumeUrl: this.resumeUrl,
      lastSeq: this.ackedSeq,
    };
  }

  /** Wait for all currently queued dispatch handlers to settle. */
  flush(): Promise<void> {
    return this.dispatchQueue;
  }

  start(): void {
    this.closedByCaller = false;
    this.connect();
  }

  close(): DiscordGatewayResumeState {
    this.closedByCaller = true;
    this.activeEpoch += 1;
    this.clearAllTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'graceful shutdown');
      } catch {
        // ignore close errors on shutdown
      }
      this.ws = null;
    }
    return this.getState();
  }

  private clearHeartbeatTimers(): void {
    if (this.firstHeartbeatTimer) {
      this.clearTimeoutFn(this.firstHeartbeatTimer);
      this.firstHeartbeatTimer = null;
    }
    if (this.heartbeatTimer) {
      this.clearIntervalFn(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearAllTimers(): void {
    this.clearHeartbeatTimers();
    if (this.reconnectTimer) {
      this.clearTimeoutFn(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.invalidSessionTimer) {
      this.clearTimeoutFn(this.invalidSessionTimer);
      this.invalidSessionTimer = null;
    }
  }

  private connect(): void {
    if (this.closedByCaller) return;
    const targetUrl = this.sessionId && this.resumeUrl ? this.resumeUrl : this.defaultGatewayUrl;
    const ws = this.wsFactory(targetUrl);
    this.ws = ws;
    this.awaitHeartbeatAck = false;

    ws.addEventListener('message', (evt: { data?: unknown }) => {
      this.handleRawMessage(evt?.data);
    });
    ws.addEventListener('close', (evt: { code?: number; reason?: string }) => {
      this.handleClose(Number(evt?.code ?? 1006), String(evt?.reason ?? ''));
    });
    ws.addEventListener('error', () => {
      this.opts.onLog?.('warn', 'Discord gateway websocket error');
    });
  }

  private sendJson(payload: Record<string, unknown>): void {
    if (!this.ws) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      this.opts.onLog?.('warn', 'Discord gateway send failed');
    }
  }

  private sendHeartbeat(): void {
    if (!this.ws) return;
    if (this.awaitHeartbeatAck) {
      this.opts.onLog?.('warn', 'Discord gateway heartbeat ACK missed; reconnecting');
      this.clearHeartbeatTimers();
      try {
        this.ws.close(4000, 'zombie connection');
      } catch {
        // ignore
      }
      return;
    }
    this.awaitHeartbeatAck = true;
    this.sendJson({ op: DISCORD_OP_HEARTBEAT, d: this.receivedSeq });
  }

  private sendIdentifyOrResume(): void {
    if (this.sessionId && this.ackedSeq !== null) {
      this.sendJson({
        op: DISCORD_OP_RESUME,
        d: {
          token: this.opts.token,
          session_id: this.sessionId,
          seq: this.ackedSeq,
        },
      });
      return;
    }
    this.sendJson({
      op: DISCORD_OP_IDENTIFY,
      d: {
        token: this.opts.token,
        intents: this.intents,
        properties: {
          os: 'linux',
          browser: 'arcops',
          device: 'arcops',
        },
      },
    });
  }

  private handleRawMessage(raw: unknown): void {
    let payload: { op?: number; t?: string | null; s?: number | null; d?: any };
    try {
      payload = JSON.parse(typeof raw === 'string' ? raw : String(raw ?? ''));
    } catch {
      return;
    }

    const eventSeq = typeof payload.s === 'number' && Number.isFinite(payload.s) ? payload.s : null;
    if (eventSeq !== null) {
      this.receivedSeq = eventSeq;
    }

    switch (payload.op) {
      case DISCORD_OP_HELLO: {
        const intervalMs = Math.max(1000, Number(payload.d?.heartbeat_interval ?? 41_250));
        this.clearHeartbeatTimers();
        const jitterMs = Math.floor(intervalMs * this.randomFn());
        this.firstHeartbeatTimer = this.setTimeoutFn(() => {
          this.sendHeartbeat();
          this.heartbeatTimer = this.setIntervalFn(() => this.sendHeartbeat(), intervalMs);
        }, jitterMs);
        this.sendIdentifyOrResume();
        break;
      }
      case DISCORD_OP_HEARTBEAT: {
        this.sendJson({ op: DISCORD_OP_HEARTBEAT, d: this.receivedSeq });
        break;
      }
      case DISCORD_OP_HEARTBEAT_ACK: {
        this.awaitHeartbeatAck = false;
        break;
      }
      case DISCORD_OP_RECONNECT: {
        this.activeEpoch += 1;
        this.clearHeartbeatTimers();
        try {
          this.ws?.close(4000, 'server requested reconnect');
        } catch {
          // ignore
        }
        break;
      }
      case DISCORD_OP_INVALID_SESSION: {
        const resumable = payload.d === true;
        if (!resumable) {
          this.activeEpoch += 1;
          this.sessionId = null;
          this.resumeUrl = null;
          this.receivedSeq = null;
          this.ackedSeq = null;
          void this.opts.onStateChange?.(this.getState());
        }
        const waitMs = 1000 + Math.floor(this.randomFn() * 4000);
        if (this.invalidSessionTimer) this.clearTimeoutFn(this.invalidSessionTimer);
        this.invalidSessionTimer = this.setTimeoutFn(() => {
          if (!this.closedByCaller) this.sendIdentifyOrResume();
        }, waitMs);
        break;
      }
      case DISCORD_OP_DISPATCH: {
        if (!payload.t) break;
        const eventType = payload.t;
        const eventData = payload.d;
        const epoch = this.activeEpoch;
        // Serialize dispatches sequentially and advance ackedSeq ONLY after
        // onDispatch succeeds; on failure reconnect without advancing ackedSeq
        // so Discord replays the missed event on RESUME.
        this.dispatchQueue = this.dispatchQueue.then(async () => {
          if (this.closedByCaller || epoch !== this.activeEpoch) return;
          if (eventType === 'READY') {
            this.reconnectAttempts = 0;
            this.sessionId =
              typeof eventData?.session_id === 'string' ? eventData.session_id : null;
            this.resumeUrl = normalizeResumeUrl(eventData?.resume_gateway_url);
          } else if (eventType === 'RESUMED') {
            this.reconnectAttempts = 0;
          }
          try {
            await this.opts.onDispatch(eventType, eventData, eventSeq);
          } catch (err) {
            this.opts.onLog?.(
              'error',
              `Discord dispatch handler failed event=${eventType}: ${(err as Error).message}`,
            );
            if (!this.closedByCaller && epoch === this.activeEpoch) {
              this.activeEpoch += 1;
              this.clearHeartbeatTimers();
              try {
                this.ws?.close(4000, 'dispatch handler failed');
              } catch {
                // ignore
              }
            }
            return;
          }
          if (epoch !== this.activeEpoch || this.closedByCaller) return;
          if (eventSeq !== null) {
            this.ackedSeq = eventSeq;
          }
          if (eventType === 'READY' || eventType === 'RESUMED') {
            void this.opts.onStateChange?.(this.getState());
          }
        });
        break;
      }
      default:
        break;
    }
  }

  private handleClose(code: number, reason: string): void {
    this.activeEpoch += 1;
    this.clearHeartbeatTimers();
    this.ws = null;
    if (this.closedByCaller) return;

    if (FATAL_CLOSE_CODES.has(code)) {
      this.closedByCaller = true;
      void this.opts.onFatalClose?.(code, reason);
      return;
    }

    if (NON_RESUMABLE_CLOSE_CODES.has(code)) {
      this.sessionId = null;
      this.resumeUrl = null;
      this.receivedSeq = null;
      this.ackedSeq = null;
      void this.opts.onStateChange?.(this.getState());
    }

    const baseDelay = Math.min(60_000, 1000 * 2 ** Math.min(this.reconnectAttempts, 6));
    this.reconnectAttempts += 1;
    const delayMs = baseDelay + Math.floor(this.randomFn() * 1000);
    this.reconnectTimer = this.setTimeoutFn(() => this.connect(), delayMs);
  }
}
