import { and, eq } from 'drizzle-orm';
import postgres from 'postgres';
import { systemDb } from '@/lib/db/tenant';
import { discordBots } from '@/db/schema';
import { decrypt } from '@/lib/crypto';
import {
  getChannel,
  getGuildChannels,
  type DiscordChannel,
  type DiscordClientOptions,
  type DiscordInteraction,
  type DiscordMessage,
} from '@/lib/discord/client';
import {
  DiscordGatewayClient,
  type DiscordGatewayClientOptions,
  type DiscordGatewayResumeState,
} from '@/lib/discord/gateway';
import { ingestDiscordEvent, type DiscordIngestHooks } from '@/lib/discord/ingest';
import { handleDiscordInteraction, type DiscordTicketHooks } from '@/lib/discord/tickets';

interface ActiveBotSession {
  botId: number;
  guildId: string;
  configFingerprint: string;
  lockClient: ReturnType<typeof postgres>;
  gateway: DiscordGatewayClient;
  channels: Map<string, DiscordChannel>;
}

const activeSessions = new Map<number, ActiveBotSession>();
let shutdownHookRegistered = false;

export interface SupervisorTickResult {
  botsActive: number;
  started: number;
  stopped: number;
  skippedLocked: number;
  errors: number;
}

export interface SupervisorDeps {
  db?: typeof systemDb;
  databaseUrl?: string;
  clientOpts?: DiscordClientOptions;
  hooks?: DiscordIngestHooks;
  ticketHooks?: DiscordTicketHooks;
  gatewayFactory?: (opts: DiscordGatewayClientOptions) => DiscordGatewayClient;
  acquireAdvisoryLock?: (
    botId: number,
  ) => Promise<{ acquired: boolean; client: ReturnType<typeof postgres> | null }>;
}

function registerShutdownHook(): void {
  if (shutdownHookRegistered) return;
  shutdownHookRegistered = true;
  const onSignal = () => {
    void shutdownDiscordGatewaySupervisor().catch((err) => {
      console.error(`[discord/supervisor] shutdown error: ${(err as Error).message}`);
    });
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
}

async function defaultAcquireAdvisoryLock(
  botId: number,
  databaseUrl: string,
): Promise<{ acquired: boolean; client: ReturnType<typeof postgres> | null }> {
  const client = postgres(databaseUrl, { max: 1, prepare: false, idle_timeout: 0 });
  try {
    const [row] = await client<{ locked: boolean }[]>`
      SELECT pg_try_advisory_lock(hashtext(${`dc-gw:${botId}`})) AS locked
    `;
    if (row?.locked) {
      return { acquired: true, client };
    }
    await client.end({ timeout: 2 }).catch(() => undefined);
    return { acquired: false, client: null };
  } catch (err) {
    await client.end({ timeout: 2 }).catch(() => undefined);
    throw err;
  }
}

async function persistResumeState(
  db: typeof systemDb,
  botId: number,
  state: DiscordGatewayResumeState,
): Promise<void> {
  await db
    .update(discordBots)
    .set({
      gatewaySessionId: state.sessionId,
      gatewayResumeUrl: state.resumeUrl,
      gatewayLastSeq: state.lastSeq,
      updatedAt: new Date(),
    })
    .where(eq(discordBots.id, botId));
}

async function stopBotSession(db: typeof systemDb, botId: number): Promise<void> {
  const session = activeSessions.get(botId);
  if (!session) return;
  activeSessions.delete(botId);

  const state = session.gateway.close();
  await persistResumeState(db, botId, state).catch((err) => {
    console.warn(
      `[discord/supervisor] persist resume failed bot=${botId}: ${(err as Error).message}`,
    );
  });
  await session.lockClient`
    SELECT pg_advisory_unlock(hashtext(${`dc-gw:${botId}`}))
  `.catch(() => undefined);
  await session.lockClient.end({ timeout: 2 }).catch(() => undefined);
}

async function hydrateChannelCache(
  token: string,
  guildId: string,
  cache: Map<string, DiscordChannel>,
  clientOpts?: DiscordClientOptions,
): Promise<void> {
  try {
    const list = await getGuildChannels(token, guildId, clientOpts);
    for (const ch of list) {
      cache.set(ch.id, ch);
    }
  } catch (err) {
    console.warn(
      `[discord/supervisor] channel cache hydrate failed guild=${guildId}: ${(err as Error).message}`,
    );
  }
}

export async function tickDiscordGatewaySupervisor(
  deps: SupervisorDeps = {},
): Promise<SupervisorTickResult> {
  registerShutdownHook();
  const db = deps.db ?? systemDb;
  const databaseUrl = deps.databaseUrl ?? process.env.DATABASE_URL ?? '';
  const result: SupervisorTickResult = {
    botsActive: 0,
    started: 0,
    stopped: 0,
    skippedLocked: 0,
    errors: 0,
  };

  const activeBots = await db.select().from(discordBots).where(eq(discordBots.status, 'active'));
  result.botsActive = activeBots.length;

  const activeIds = new Set(activeBots.map((b) => b.id));
  for (const runningId of [...activeSessions.keys()]) {
    if (!activeIds.has(runningId)) {
      await stopBotSession(db, runningId);
      result.stopped += 1;
    }
  }

  for (const bot of activeBots) {
    const configFingerprint = `${bot.encryptedBotToken}:${bot.guildId}`;
    const existingSession = activeSessions.get(bot.id);
    let restartedConfigChange = false;
    if (existingSession) {
      if (existingSession.configFingerprint === configFingerprint) continue;
      // Token or guild rotated via PATCH — stop stale socket, drop stale resume state, and restart.
      await stopBotSession(db, bot.id);
      await persistResumeState(db, bot.id, {
        sessionId: null,
        resumeUrl: null,
        lastSeq: null,
      }).catch(() => undefined);
      result.stopped += 1;
      restartedConfigChange = true;
    }

    const token = decrypt(bot.encryptedBotToken, bot.ciphertextKeyId);
    if (!token) {
      result.errors += 1;
      await db
        .update(discordBots)
        .set({ status: 'error', lastError: 'bot_token_decrypt_failed', updatedAt: new Date() })
        .where(eq(discordBots.id, bot.id));
      continue;
    }

    let lockClient: ReturnType<typeof postgres> | null = null;
    try {
      const lock = deps.acquireAdvisoryLock
        ? await deps.acquireAdvisoryLock(bot.id)
        : await defaultAcquireAdvisoryLock(bot.id, databaseUrl);
      if (!lock.acquired || !lock.client) {
        result.skippedLocked += 1;
        continue;
      }
      lockClient = lock.client;

      const channels = new Map<string, DiscordChannel>();
      await hydrateChannelCache(token, bot.guildId, channels, deps.clientOpts);

      const gatewayOpts: DiscordGatewayClientOptions = {
        token,
        initialState: restartedConfigChange
          ? { sessionId: null, resumeUrl: null, lastSeq: null }
          : {
              sessionId: bot.gatewaySessionId ?? null,
              resumeUrl: bot.gatewayResumeUrl ?? null,
              lastSeq: bot.gatewayLastSeq ?? null,
            },
        onStateChange: async (state) => {
          await persistResumeState(db, bot.id, state);
        },
        onFatalClose: async (code, reason) => {
          const msg = `gateway_fatal_${code}: ${reason || 'closed'}`.slice(0, 500);
          await db
            .update(discordBots)
            .set({ status: 'error', lastError: msg, updatedAt: new Date() })
            .where(
              and(
                eq(discordBots.id, bot.id),
                eq(discordBots.encryptedBotToken, bot.encryptedBotToken),
                eq(discordBots.guildId, bot.guildId),
              ),
            );
          if (activeSessions.get(bot.id)?.configFingerprint === configFingerprint) {
            await stopBotSession(db, bot.id);
          }
        },
        onLog: (level, msg) => {
          if (level === 'error') console.error(`[discord/gw:${bot.id}] ${msg}`);
          else console.warn(`[discord/gw:${bot.id}] ${msg}`);
        },
        onDispatch: async (eventType, data) => {
          if (eventType === 'GUILD_CREATE' && data && typeof data === 'object') {
            const payload = data as {
              id?: string;
              channels?: DiscordChannel[];
              threads?: DiscordChannel[];
            };
            if (payload.id === bot.guildId) {
              for (const ch of payload.channels ?? []) channels.set(ch.id, ch);
              for (const th of payload.threads ?? []) channels.set(th.id, th);
            }
            return;
          }
          if (
            (eventType === 'CHANNEL_CREATE' ||
              eventType === 'CHANNEL_UPDATE' ||
              eventType === 'THREAD_CREATE' ||
              eventType === 'THREAD_UPDATE') &&
            data &&
            typeof data === 'object'
          ) {
            const ch = data as DiscordChannel;
            if (ch.id && (!ch.guild_id || ch.guild_id === bot.guildId)) {
              channels.set(ch.id, ch);
            }
            return;
          }
          if (eventType === 'INTERACTION_CREATE' && data && typeof data === 'object') {
            try {
              await handleDiscordInteraction(bot.id, data as DiscordInteraction, {
                db,
                clientOpts: deps.clientOpts,
                ticketHooks: deps.ticketHooks,
              });
            } catch (err) {
              console.error(
                `[discord/supervisor] interaction failed bot=${bot.id}: ${(err as Error).message}`,
              );
            }
            return;
          }
          if (eventType === 'MESSAGE_CREATE' && data && typeof data === 'object') {
            const msg = data as DiscordMessage;
            if (!msg.id || !msg.channel_id) return;
            let channel = channels.get(msg.channel_id);
            if (!channel) {
              try {
                const fetched = await getChannel(token, msg.channel_id, deps.clientOpts);
                if (fetched?.id) {
                  channel = fetched;
                  channels.set(fetched.id, fetched);
                }
              } catch {
                // Fall back to minimal placeholder if channel fetch fails transiently.
              }
            }
            const resolvedChannel: DiscordChannel = channel ?? {
              id: msg.channel_id,
              type: 0,
              guild_id: msg.guild_id,
            };
            const parentChannel = resolvedChannel.parent_id
              ? (channels.get(resolvedChannel.parent_id) ?? null)
              : null;
            await ingestDiscordEvent(bot.id, msg, resolvedChannel, {
              db,
              parentChannel,
              hooks: deps.hooks,
            });
          }
        },
      };

      const gateway = deps.gatewayFactory
        ? deps.gatewayFactory(gatewayOpts)
        : new DiscordGatewayClient(gatewayOpts);

      activeSessions.set(bot.id, {
        botId: bot.id,
        guildId: bot.guildId,
        configFingerprint,
        lockClient,
        gateway,
        channels,
      });
      gateway.start();
      result.started += 1;
    } catch (err) {
      result.errors += 1;
      if (lockClient) {
        await lockClient`SELECT pg_advisory_unlock(hashtext(${`dc-gw:${bot.id}`}))`.catch(
          () => undefined,
        );
        await lockClient.end({ timeout: 2 }).catch(() => undefined);
      }
      await db
        .update(discordBots)
        .set({ lastError: (err as Error).message.slice(0, 500), updatedAt: new Date() })
        .where(eq(discordBots.id, bot.id))
        .catch(() => undefined);
    }
  }

  return result;
}

export async function shutdownDiscordGatewaySupervisor(
  db: typeof systemDb = systemDb,
): Promise<void> {
  const ids = [...activeSessions.keys()];
  await Promise.all(ids.map((id) => stopBotSession(db, id)));
}

export function getActiveDiscordGatewayBotIds(): number[] {
  return [...activeSessions.keys()];
}
