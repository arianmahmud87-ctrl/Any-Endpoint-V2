# AGENTS.md — Any-Endpoint-V2 (MyProxy SaaS)

Guidance for AI coding agents working on or deploying this repository. Read this file first.

## What this project is

A secure proxy service that lets users call an OpenAI-compatible API using their ChatGPT subscription's Codex access:

```
User → MyProxy API Key (sk-myproxy-xxx) → Proxy Gateway → ChatGPT Token → Upstream API
```

Users authenticate their ChatGPT account via OAuth device-code flow; tokens are stored AES-256-GCM-encrypted in PostgreSQL. Users generate `sk-myproxy-xxx` API keys (HMAC-SHA256 hashed at rest) and use them against the proxy gateway, which exposes OpenAI-style endpoints (`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/models`).

## Repository layout

| Path | Purpose |
|------|---------|
| `src/web/` | Web API server (Fastify, port 3000) — auth sessions, API keys, credentials, Codex connection routes |
| `src/proxy/` | Proxy gateway (Fastify, port 8080) — API-key auth, upstream forwarding, SSE streaming |
| `src/worker/` | BullMQ background worker — token refresh scheduler/processors |
| `src/codex/` | ChatGPT OAuth + device-code flow implementation |
| `src/providers/` | Kimi/Gemini provider registry (routing by model prefix) |
| `src/db/` | Prisma client |
| `src/utils/` | API-key generation/hashing, encryption helpers |
| `src/config.ts` | Central config, reads env vars |
| `src/scripts/generate-keys.ts` | Generates `AUTH_SECRET`, `TOKEN_ENCRYPTION_KEY`, `API_KEY_HASH_SECRET` |
| `prisma/` | Schema + migrations (PostgreSQL) |
| `frontend/` | Vite + React 19 + shadcn/ui dashboard; built to static files, served by nginx |
| `frontend/deploy/nginx.conf` | Reverse proxy: TLS termination, routes to web API and proxy |
| `docker-compose.yml` | Full stack: postgres, redis, web, proxy, frontend |
| `Dockerfile.backend` | Multi-stage build shared by `web` and `proxy` services |

## Tech stack

- Node.js >= 20.18, TypeScript (ESM, run via `tsx`; `npm run build` = `tsc --noEmit` type check only)
- Fastify 5, Prisma 5 + PostgreSQL 16, BullMQ + Redis 7, ioredis, ws
- Frontend: Vite, React 19, Tailwind, shadcn/ui (Radix), vitest
- Deploy: Docker Compose + nginx + Let's Encrypt (certbot webroot at `certbot/webroot`)

## Setup on a fresh server (full guide)

### Prerequisites

- Docker with the Compose plugin, and Node.js >= 20.18 (only needed for local dev / key generation outside Docker)
- A domain with DNS A-record pointing at the server (production TLS)
- Google OAuth credentials (for user login)
- OpenAI/ChatGPT upstream access details

### 1. Clone and configure environment

```bash
git clone https://github.com/arianmahmud87-ctrl/Any-Endpoint-V2.git
cd Any-Endpoint-V2
cp .env.example .env
```

Generate the secrets (requires Node deps for `tsx`; alternatively use `npx tsx`):

```bash
npm install
npx tsx src/scripts/generate-keys.ts >> .env
```

Then edit `.env` and fill in:

| Variable | Notes |
|----------|-------|
| `DATABASE_URL` | Defaults work with the compose Postgres (`myproxy:myproxy@postgres:5432/myproxy`); the compose file overrides it for containers anyway |
| `REDIS_URL` | `redis://redis:6379` inside compose |
| `AUTH_SECRET` | From generate-keys output |
| `TOKEN_ENCRYPTION_KEY` | 64-char hex from generate-keys output — **back this up; losing it makes stored tokens unrecoverable** |
| `API_KEY_HASH_SECRET` | From generate-keys output |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth app (authorized redirect URI: `https://<domain>/api/auth/callback/google` — check `src/web/auth-session.ts` for the exact callback path). **Optional since the local-login patch**: leave both empty to disable Google login |
| `LOCAL_AUTH_EMAIL` / `LOCAL_AUTH_PASSWORD` | Local password login (optional, min 12 chars). `POST /api/auth/local` with `{email, password}` creates a session cookie; the login page shows a password form. The local user gets `role: "admin"` when its email matches `ADMIN_EMAIL` |
| `UPSTREAM_BASE_URL` | Upstream API base URL the proxy forwards to |
| `DOMAIN` | e.g. `https://your-domain.example`; `http://<ip>` is allowed for IP-only deployments (cookies then drop the `Secure` flag and `cookieDomain` is omitted for bare IPs) |

**Do not commit `.env`.** It is gitignored (`.env*` except `.env.example`).

### 2. Configure the domain (production)

- `frontend/deploy/nginx.conf` currently ships an **HTTP-only** `default_server` (bare-IP deployments, no TLS). For a domain with TLS, restore the TLS server block from git history: `server_name`/ssl_certificate for your domain, the port-80 ACME-challenge location + HTTPS redirect, and re-add the `443:443` port + `/etc/letsencrypt` + `certbot/webroot` mounts to the `frontend` service in `docker-compose.yml`.
- Update `DOMAIN` in `.env` to match.

### 3. Issue TLS certificates (production)

The frontend container mounts `/etc/letsencrypt` read-only and `certbot/webroot` for the ACME challenge:

```bash
sudo apt-get install -y certbot
sudo certbot certonly --webroot -w ./certbot/webroot -d your-domain.example -d www.your-domain.example
```

(Port 80 must be reachable; bring the frontend container up once on plain HTTP, or run certbot standalone before starting the stack.)

For local development, skip TLS and run the dev servers instead (see "Local development").

### 4. Build and start the stack

```bash
docker compose build
docker compose up -d
```

The `web` container runs `npx prisma migrate deploy` automatically on start. Verify:

```bash
docker compose ps
docker compose logs -f web      # migrations applied, server on :3000
docker compose logs -f proxy    # gateway on :8080
```

The worker (`src/worker`) is **not** in docker-compose; if token auto-refresh is needed, run it as an additional container/process:

```bash
docker compose run -d --name worker web node --import tsx src/worker/index.ts
```

(or add a proper `worker` service mirroring `web` with that command).

### 5. Smoke test

```bash
# Web API up
curl http://localhost:3000/api/keys        # expect 401/auth error, not connection refused

# Proxy gateway up
curl http://localhost:8080/v1/models -H "Authorization: Bearer sk-myproxy-invalid"   # expect 401

# Through nginx (production)
curl https://your-domain.example/v1/models -H "Authorization: Bearer sk-myproxy-invalid"
```

Then in the UI: sign in with Google, connect a ChatGPT account via the device-code flow, create an API key, and make a test call:

```bash
curl https://your-domain.example/v1/chat/completions \
  -H "Authorization: Bearer sk-myproxy-xxx" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-4","messages":[{"role":"user","content":"Hello"}]}'
```

### Migrating from an existing server

The repo does **not** contain runtime data. To move an existing deployment, also transfer:

1. **Database** — `pg_dump` the `myproxy` database on the old server, restore into the new Postgres volume.
2. **`.env`** — the exact same `TOKEN_ENCRYPTION_KEY` and `API_KEY_HASH_SECRET` are required, or all stored ChatGPT tokens and existing API keys become invalid.
3. **Let's Encrypt certs** — `/etc/letsencrypt` (or just re-issue on the new server).

## Fresh-server rebuild checklist (hand this to an AI agent)

The repo is self-contained; a new server can be provisioned end-to-end from this file. Execute in order and verify each step before continuing:

1. **Prereqs** — Ubuntu server with Docker + Compose plugin, and Node.js >= 20.18 on the host (only for secret generation). DNS A-record for the domain pointing at the server. Google OAuth credentials. Clone: `git clone https://github.com/arianmahmud87-ctrl/Any-Endpoint-V2.git` (prefer a clean path like `/opt/myproxy`, not `$HOME`; the root `.gitignore` also supports a `$HOME` checkout).
2. **Env** — `cp .env.example .env`, then `npm install && npx tsx src/scripts/generate-keys.ts >> .env`. Fill in `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `UPSTREAM_BASE_URL`, `DOMAIN`. Optionally set `ADMIN_EMAIL` to bootstrap the first admin.
3. **Domain config** — replace every `anyendpoint.online` in `frontend/deploy/nginx.conf` with your domain (server_name + cert paths).
4. **Build & start** — `docker compose build && docker compose up -d`. The `web` container auto-runs `prisma migrate deploy`. Confirm with `docker compose ps` and `docker compose logs web`.
5. **Worker** — start it explicitly (not in compose): `docker compose run -d --name worker web node --import tsx src/worker/index.ts`.
6. **TLS** — with port 80 open: `sudo certbot certonly --webroot -w ./certbot/webroot -d your-domain -d www.your-domain`, then `docker compose restart frontend`.
7. **Smoke test** — `curl http://localhost:3000/api/keys` (expect 401, not refused), `curl http://localhost:8080/v1/models -H "Authorization: Bearer sk-myproxy-invalid"` (expect 401), and the same through `https://<domain>`.
8. **First run** — sign in via Google, connect a ChatGPT account (device-code flow), create an API key, and make one test `/v1/chat/completions` call.
9. **If migrating old data** — follow "Migrating from an existing server" above (same `TOKEN_ENCRYPTION_KEY` and `API_KEY_HASH_SECRET` are mandatory).

Do not commit `.env` or `frontend/.env.production`; do not run `git add .` from a `$HOME` checkout.

## Local development (no Docker for app processes)

```bash
docker compose up -d postgres redis
npm install
npm run db:generate
npm run db:migrate
npm run dev:web      # terminal 1 — web API :3000
npm run dev:proxy    # terminal 2 — gateway :8080
npm run dev:worker   # terminal 3 — background worker
cd frontend && npm install && npm run dev   # terminal 4 — Vite dev server
```

## Common commands

| Task | Command |
|------|---------|
| Type check | `npm run build` (root) |
| Prisma client | `npm run db:generate` |
| Dev migration | `npm run db:migrate` |
| Prod migration | `npx prisma migrate deploy` |
| Frontend build | `cd frontend && npm run build` |
| Frontend tests | `cd frontend && npm test` |
| Frontend lint | `cd frontend && npm run lint` |

## Conventions and gotchas for agents

- **Admin & feature flags**: `ADMIN_EMAIL` (optional env var) grants the matching Google account `role: "admin"` on sign-in. Admin routes live in `src/web/routes/admin.ts` (`GET /api/admin/users`, `GET/PUT /api/admin/flags/:key`, `DELETE /api/admin/sessions/:id`, plus public `GET /api/flags` for any authenticated user). Flags come from the `FeatureFlag` table via `src/web/feature-flags.ts` (30s in-memory cache); allowed keys: `playground`, `api_keys`, `profiles`, `proxy_access`. Locked features return 403 `{ error: "feature_locked" }`; there is no backend playground-execution endpoint, so `playground` is enforced only as a lock notice via `/api/flags`.
- **Kimi & Gemini providers**: `src/providers/registry.ts` defines non-Codex providers (`kimi` = Moonshot OpenAI-compatible API, `gemini` = Google AI OpenAI-compatible endpoint). Users add API keys via `src/web/routes/providers.ts` (`POST/GET /api/providers/credentials`, `POST .../:id/:action`, `DELETE .../:id`); keys are stored AES-256-GCM-encrypted in the `ProviderCredential` table. The proxy routes `/v1/chat/completions` by model prefix (`kimi-*`/`moonshot-*`/`kimi-for-coding`/bare Kimi Code ids `k3`, `k3.1-pro`, `k2.*` → Kimi, `gemini-*`/`google/gemini-*` → Gemini, optional `kimi/`-style prefixes stripped before forwarding); everything else keeps going to the Codex ChatGPT backend. Provider forwarding lives in `forwardToProvider` (`src/proxy/upstream.ts`) — plain HTTP + SSE passthrough, retries the next stored key of the same provider on retryable errors. Base URLs: `KIMI_BASE_URL` / `GEMINI_BASE_URL` env overrides. Web `/api/models` merges live provider `/models` lists (static fallback per provider) so the dashboard/playground shows them. API keys don't expire — the worker doesn't refresh them.
- **Kimi & Gemini OAuth**: `ProviderCredential.authType` distinguishes `"apikey"` from `"oauth"` (access/refresh tokens + `expiresAt` in the same encrypted columns).
  - *Kimi* (`src/providers/kimi-oauth.ts`): real device-code flow against `https://auth.kimi.com` (public kimi-cli client id) — `POST /api/providers/oauth/kimi/connect` returns a verification URL + user code, the BullMQ worker (`provider-device-auth` queue, `processProviderDeviceAuth`) polls until approval and stores the credential; the UI polls `GET /api/providers/oauth/jobs/:jobId`. Calls go to the Kimi Code endpoint `https://api.kimi.com/coding/v1` (`KIMI_OAUTH_BASE_URL` override). `ConnectionJob.provider` namespaces these rows from Codex device flows.
  - *Gemini* (`src/providers/gemini-oauth.ts`): authorization-code + PKCE using the public Antigravity CLI installed-app client (Google renamed the Gemini CLI to Antigravity and retired the old "Code Assist for individuals" free tier). The client's redirect is a live page (`https://antigravity.google/oauth-callback`) that displays the code — paste-back flow: `POST /api/providers/oauth/gemini/start` then `POST .../gemini/complete` (accepts the full URL, the query string, or the bare code).
  - **Gemini transport** (`src/proxy/gemini-oauth-backend.ts`): calls the Code Assist relay `https://daily-cloudcode-pa.googleapis.com` (fallback `cloudcode-pa.googleapis.com`) at `/v1internal:generateContent` / `:streamGenerateContent?alt=sse`. Three hard requirements: the official CLI fingerprint header (`User-Agent: antigravity/cli/<ver> (aidev_client; …; cl=<build>; auth_method=consumer)`, env `GEMINI_WIRE_VERSION`/`GEMINI_WIRE_BUILD`), the envelope `{project, model, request, requestType:"agent", userAgent:"antigravity", requestId}`, and runtime model ids — bare public ids are remapped by effort (`gemini-3.8-flash` → `-low`/`-medium`/`-high` via `reasoning_effort`, see `RUNTIME_ROUTING`). The credential's `projectId` is bound in the envelope (per-user GCP project; set via SQL or onboarding: `v1internal:onboardUser` with `standard-tier`; `loadCodeAssist` reports allowed tiers).
  - **Model catalog**: `/api/models` calls `v1internal:fetchAvailableModels` with the same fingerprint to get the live list + display names + quota; `registry.ts` `oauthFallbackModels` is the static fallback. Antigravity also serves Claude (`claude-sonnet-4-6`, `claude-opus-4-6-thinking`) and `gpt-oss-120b` through the same credential — `routeProvider` sends `claude*`/`gpt-oss*` models here too.
  - OAuth access tokens are refreshed lazily in the proxy (`src/providers/refresh.ts`, single-flight, 60s window) right before a request; a failed refresh disables the credential so the UI shows it needs reconnecting.
- **Usage tokens**: `UsageLog` has `promptTokens`/`completionTokens`, filled from upstream usage in `src/proxy/server.ts` (streaming passthrough stays 0). Token aggregates are at `GET /api/usage/tokens`.

- **Never commit secrets**: `.env`, `frontend/.env.production`, any `**/auth.json`. The root `.gitignore` ignores all dotfiles (`.*`) except whitelisted ones (`.gitignore`, `.dockerignore`, `frontend/.gitignore`, `frontend/.dockerignore`, `.env.example`) — this keeps IDE git features working when the repo lives in `$HOME`; keep that rule intact and still never `git add .`.
- `frontend-source/` is a nested, unrelated git repo (contains only `rork.json`) — leave it alone unless asked.
- Backend runs TypeScript directly via `tsx`; there is no compiled `dist` output. `npm run build` is a type check — keep it green.
- Prisma migrations are deployed with `migrate deploy` in containers; create new migrations with `npm run db:migrate` locally.
- Ports: web API 3000, proxy 8080, nginx 80/443. Both backend containers share `Dockerfile.backend`; the command differs in compose.
- Token encryption is AES-256-GCM (`src/utils/encryption.ts`); API keys are shown to the user exactly once, then only HMAC-SHA256 hashes are stored (`src/utils/api-key.ts`).
- Frontend uses `npm install --legacy-peer-deps` (see `frontend/Dockerfile`) due to React 19 peer ranges — match that if install fails.
- nginx upstream names (`web_api`, `proxy_api`) are defined in `frontend/deploy/nginx.conf`; check it before changing container names or ports.
