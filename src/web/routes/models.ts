import { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { prisma } from "../../db/client.js";
import { authMiddleware, requireAuth } from "../auth-middleware.js";
import { decryptToken } from "../../utils/encryption.js";
import { extractAccountId } from "../../proxy/codex-backend.js";
import { loadConfig } from "../../config.js";
import { PROVIDERS, fallbackModelsFor, type ProviderId } from "../../providers/registry.js";
import { freshAccessToken } from "../../providers/refresh.js";
import { ANTIGRAVITY_USER_AGENT } from "../../proxy/gemini-oauth-backend.js";

const config = loadConfig();
const CACHE_TTL_SECONDS = 300;
const CODEX_CLI_VERSION = process.env.CODEX_CLI_VERSION || "0.153.4";
const CODEX_MODELS_URL = process.env.CODEX_MODELS_URL || "https://chatgpt.com/backend-api/codex/models";

export interface ModelOption { id: string; label: string; }

/** Curated defaults, overridable with the AVAILABLE_MODELS env var (comma-separated ids). */
const FALLBACK_MODELS: ModelOption[] = (config.availableModels?.length
  ? config.availableModels
  : ["gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"]
).map((id) => ({ id, label: prettify(id) }));

const REASONING_EFFORTS: ModelOption[] = [
  { id: "light", label: "Light" },
  { id: "medium", label: "Medium" },
  { id: "high", label: "High" },
  { id: "extra-high", label: "Extra High" },
  { id: "ultra", label: "Ultra" },
];

/** "gpt-5.6-terra" -> "GPT-5.6 Terra" */
function prettify(id: string): string {
  let out = "";
  id.split("-").forEach((part, i) => {
    const token = i === 0 && /^[a-z]+$/.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1);
    if (i === 0) out = token;
    else out += /^\d/.test(part) ? `-${token}` : ` ${token}`;
  });
  return out;
}

let redis: Redis | null = null;
try {
  redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
  redis.on("error", () => { /* cache is best-effort */ });
} catch {
  redis = null;
}

/** Auto-grab the model list from the upstream API using the user's active credential. */
async function fetchUpstreamModels(userId: string, log: { warn: (msg: string) => void }): Promise<ModelOption[] | null> {
  const now = new Date();
  const credential = await prisma.codexCredential.findFirst({
    where: { userId, revokedAt: null, status: "active", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    orderBy: [{ lastUsedAt: "asc" }, { createdAt: "asc" }],
  });
  if (!credential) return null;
  let token: string;
  try {
    token = decryptToken(credential.accessToken, config.tokenEncryptionKey);
  } catch {
    return null;
  }
  try {
    // API-key mode: a custom UPSTREAM_BASE_URL speaks the platform /models shape.
    if (config.upstreamBaseUrl) {
      const res = await fetch(`${config.upstreamBaseUrl.replace(/\/$/, "")}/models`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        log.warn(`Upstream /models returned ${res.status}`);
        return null;
      }
      const data = await res.json() as { data?: { id?: unknown }[] };
      const ids = (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0);
      return ids.length ? [...new Set(ids)].sort().map((id) => ({ id, label: prettify(id) })) : null;
    }
    // ChatGPT subscription tokens are rejected by api.openai.com; the Codex backend
    // exposes its own model list, gated by client_version + chatgpt-account-id.
    const accountId = extractAccountId(token);
    const res = await fetch(`${CODEX_MODELS_URL}?client_version=${CODEX_CLI_VERSION}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": `codex_cli_rs/${CODEX_CLI_VERSION} (proxy; node ${process.version})`,
        originator: "codex_cli_rs",
        version: CODEX_CLI_VERSION,
        ...(accountId ? { "chatgpt-account-id": accountId } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      log.warn(`Codex /models returned ${res.status}`);
      return null;
    }
    const data = await res.json() as { models?: { slug?: unknown; id?: unknown }[]; data?: { slug?: unknown; id?: unknown }[] };
    const list = data.models ?? data.data ?? [];
    const ids = list.map((m) => (typeof m.slug === "string" && m.slug ? m.slug : m.id)).filter((id): id is string => typeof id === "string" && id.length > 0);
    if (!ids.length) return null;
    return [...new Set(ids)].sort().map((id) => ({ id, label: prettify(id) }));
  } catch {
    return null;
  }
}

/** Fetch live model lists from the user's Kimi/Gemini credentials; fall back to static lists. */
async function fetchProviderModels(userId: string, log: { warn: (msg: string) => void }): Promise<{ models: ModelOption[]; live: boolean }> {
  const credentials = await prisma.providerCredential.findMany({ where: { userId, revokedAt: null, status: "active" } });
  const out: ModelOption[] = [];
  let anyLive = false;
  for (const provider of ["kimi", "gemini"] as ProviderId[]) {
    const rows = credentials.filter((c) => c.provider === provider);
    if (!rows.length) continue;
    let live: string[] = [];
    let liveLabels: Map<string, string> | null = null;
    for (const row of rows) {
      try {
        if (provider === "gemini" && row.authType === "oauth") {
          // Antigravity OAuth tokens: the relay's own catalog with quota info.
          const apiKey = await freshAccessToken(row, config.tokenEncryptionKey);
          const res = await fetch(`${config.geminiCodeAssistUrl ?? "https://daily-cloudcode-pa.googleapis.com"}/v1internal:fetchAvailableModels`, {
            method: "POST",
            headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "User-Agent": ANTIGRAVITY_USER_AGENT },
            body: JSON.stringify({ project: row.projectId ?? "" }),
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) { log.warn(`Gemini Code Assist fetchAvailableModels returned ${res.status}`); throw new Error("not ok"); }
          const data = await res.json() as { models?: Record<string, { displayName?: string; isInternal?: boolean }> };
          liveLabels = new Map();
          for (const [id, m] of Object.entries(data.models ?? {})) {
            if (m.isInternal || id.endsWith("-disabled") || id.endsWith("-tiered")) continue;
            live.push(id);
            if (m.displayName) liveLabels.set(id, m.displayName);
          }
          continue;
        }
        // Lazily refresh OAuth access tokens — stored ones expire.
        const apiKey = row.authType === "oauth" ? await freshAccessToken(row, config.tokenEncryptionKey) : decryptToken(row.apiKey, config.tokenEncryptionKey);
        const baseUrl = provider === "kimi" ? (row.authType === "oauth" ? config.kimiOauthBaseUrl : config.kimiBaseUrl) : config.geminiBaseUrl;
        const res = await fetch(`${baseUrl}/models`, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10_000) });
        if (!res.ok) { log.warn(`${PROVIDERS[provider].label} /models returned ${res.status}`); throw new Error("not ok"); }
        const data = await res.json() as { data?: { id?: unknown }[] };
        live.push(...(data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === "string" && id.length > 0));
      } catch { /* try the next key */ }
    }
    if (live.length) anyLive = true;
    const ids = live.length ? [...new Set(live)] : rows.flatMap((r) => fallbackModelsFor(provider, r.authType));
    out.push(...ids.map((id) => ({ id, label: liveLabels?.get(id) ?? prettify(id) })));
  }
  return { models: out, live: anyLive };
}

export async function modelRoutes(app: FastifyInstance) {
  app.get<{ Querystring: { refresh?: string } }>("/api/models", { preHandler: authMiddleware }, async (request) => {
    const user = await requireAuth(request);
    const refresh = request.query.refresh === "1";
    const cacheKey = `models:${user.id}`;

    if (!refresh && redis) {
      const cached = await redis.get(cacheKey).catch(() => null);
      if (cached) return JSON.parse(cached);
    }

    const upstream = await fetchUpstreamModels(user.id, request.log);
    const provider = await fetchProviderModels(user.id, request.log);
    const payload = {
      models: [...(upstream ?? FALLBACK_MODELS), ...provider.models],
      reasoning_efforts: REASONING_EFFORTS,
      source: upstream || provider.live ? "upstream" : "fallback",
      fetched_at: new Date().toISOString(),
    };
    if (redis) redis.set(cacheKey, JSON.stringify(payload), "EX", CACHE_TTL_SECONDS).catch(() => { /* best-effort */ });
    return payload;
  });
}
