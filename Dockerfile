# syntax=docker/dockerfile:1

# Monorepo layout (2026-08): build context is the REPO ROOT. The service being
# deployed is apps/server (TanStack Start + nitro, bun preset). Zeabur builds
# this Dockerfile from the repo root, so no Zeabur config change is required.
#
# nitro preset is pinned in BOTH apps/server/vite.config.ts and here
# (ENV NITRO_PRESET=bun) - without the pin, Nitro auto-detects Zeabur's
# builder and emits `.zeabur/output/...` instead of `.output`, breaking
# `COPY /app/apps/server/.output`. See knowledge/tools/zeabur.md.

# ─── Stage 1: Install all deps + build ───────────────────────────────────────
FROM oven/bun:1.3 AS build
WORKDIR /app

# Workspace manifests first for layer caching.
COPY package.json bun.lock bunfig.toml turbo.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/oauth-relay/package.json apps/oauth-relay/package.json
COPY apps/inbox-ingest/package.json apps/inbox-ingest/package.json

# --ignore-scripts: the only gyp consumer is better-sqlite3 (legacy sqlite->pg
# import scripts; never imported by the server or the vite build) and the base
# image ships no Python toolchain. Build tooling (esbuild/rollup) uses prebuilt
# platform binaries, so skipping lifecycle scripts is safe here.
RUN bun install --frozen-lockfile --ignore-scripts --filter arcops-server

COPY apps/server ./apps/server

# Belt-and-braces with the pinned preset in vite.config.ts.
ENV NITRO_PRESET=bun
WORKDIR /app/apps/server
RUN bun run build

# Prune to production deps only.
WORKDIR /app
RUN rm -rf node_modules && bun install --frozen-lockfile --production --ignore-scripts --filter arcops-server

# ─── Stage 2: Production runtime ─────────────────────────────────────────────
FROM oven/bun:1.3-slim
WORKDIR /app

RUN groupadd --system --gid 1001 appgroup && \
    useradd --system --uid 1001 --gid 1001 --no-create-home appuser

COPY --from=build --chown=appuser:appgroup /app/package.json ./
COPY --from=build --chown=appuser:appgroup /app/apps/server/package.json ./apps/server/package.json
COPY --from=build --chown=appuser:appgroup /app/apps/server/.output ./.output
COPY --from=build --chown=appuser:appgroup /app/node_modules ./node_modules
COPY --from=build --chown=appuser:appgroup /app/apps/server/agent-knowledge ./agent-knowledge
# Guarded recovery/migration commands plus migration truth are retained so
# operators can use the running service connection without exporting it.
COPY --from=build --chown=appuser:appgroup /app/apps/server/scripts/rebuild-arcops-dev-baseline.ts ./ops/rebuild-arcops-dev-baseline.ts
COPY --from=build --chown=appuser:appgroup /app/apps/server/scripts/manage-platform-access.ts ./ops/manage-platform-access.ts
COPY --from=build --chown=appuser:appgroup /app/apps/server/src/db/migrations ./ops/migrations

USER appuser

ENV NODE_ENV=production
ENV PORT=8080
ENV ARCOPS_MIGRATIONS_FOLDER=/app/ops/migrations
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# .output is served from /app (cwd) exactly as before the monorepo move.
CMD ["bun", ".output/server/index.mjs"]
