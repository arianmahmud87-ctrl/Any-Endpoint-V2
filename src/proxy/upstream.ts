import { FastifyRequest, FastifyReply } from "fastify";
import { randomUUID } from "crypto";
import { callCodexBackend } from "./codex-backend.js";
import { prisma } from "../db/client.js";
import type { ProviderKey } from "./auth.js";
import { PROVIDERS, fallbackModelsFor, routeProvider, stripProviderPrefix, type ProviderId } from "../providers/registry.js";
import { freshAccessToken } from "../providers/refresh.js";
import { callGeminiBackend, getCatalogModels, resolveRuntimeModel } from "./gemini-oauth-backend.js";

/**
 * Upstream routing.
 *
 * Codex credentials are ChatGPT-subscription OAuth tokens, so requests go to
 * the Codex subscription backend (wss://chatgpt.com/backend-api/codex/responses,
 * Responses API over WebSocket). Kimi and Gemini credentials are API keys for
 * their OpenAI-compatible HTTP endpoints, routed to by model prefix
 * ("kimi-*"/"moonshot-*" → Kimi, "gemini-*" → Gemini). Setting
 * UPSTREAM_BASE_URL switches back to plain passthrough mode.
 */

const SUPPORTED_PATHS = ["/chat/completions", "/models"];

export function isSupportedPath(path: string): boolean {
  const normalizedPath = path.startsWith("/v1") ? path.slice(3) : path;
  return SUPPORTED_PATHS.some((supported) => normalizedPath === supported || normalizedPath.startsWith(supported + "/"));
}

function retryable(status: number): boolean { return status === 401 || status === 408 || status === 409 || status === 429 || status >= 500; }

const FALLBACK_MODELS = ["gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"];

interface ForwardOptions {
  accessToken: string;
  accessTokens?: string[];
  intelligentSwitcher?: boolean;
  upstreamBaseUrl?: string;
  providerKeys?: ProviderKey[];
  tokenEncryptionKey?: string;
  kimiBaseUrl?: string;
  kimiOauthBaseUrl?: string;
  geminiBaseUrl?: string;
}

function sendModelList(reply: FastifyReply, options: ForwardOptions): void {
  const created = Math.floor(Date.now() / 1000);
  const ids = [...FALLBACK_MODELS];
  for (const key of options.providerKeys ?? []) {
    ids.push(...fallbackModelsFor(key.provider, key.authType));
  }
  reply.send({
    object: "list",
    data: [...new Set(ids)].map((id) => ({ id, object: "model", created, owned_by: routeProvider(id) ?? "openai" })),
  });
}

/** Token usage extracted from an upstream response, when available. */
export interface UpstreamUsage { prompt_tokens: number; completion_tokens: number }

export async function forwardToUpstream(request: FastifyRequest, reply: FastifyReply, options: ForwardOptions): Promise<UpstreamUsage | undefined> {
  const requestPath = request.url.split("?")[0];
  let normalizedPath = requestPath.startsWith("/v1") ? requestPath.slice(3) : requestPath;
  // Tolerate clients whose base URL already ends in /chat/completions.
  if (normalizedPath.endsWith("/chat/completions/chat/completions")) normalizedPath = "/chat/completions";
  if (!isSupportedPath(normalizedPath)) {
    reply.status(403).send({ error: { message: `Endpoint not supported. Supported: ${SUPPORTED_PATHS.join(", ")}`, type: "unsupported_endpoint" } });
    return undefined;
  }

  // API-key mode: plain passthrough to a custom upstream (e.g. api.openai.com).
  if (options.upstreamBaseUrl) {
    return passthrough(request, reply, normalizedPath, options);
  }

  if (normalizedPath === "/models" || normalizedPath.startsWith("/models/")) {
    sendModelList(reply, options);
    return undefined;
  }

  if (normalizedPath !== "/chat/completions" || request.method !== "POST") {
    reply.status(403).send({ error: { message: "Only POST /v1/chat/completions and GET /v1/models are supported with Codex subscription credentials", type: "unsupported_endpoint" } });
    return undefined;
  }

  const body = request.body as Record<string, unknown> | undefined;
  if (!body || typeof body.model !== "string" || !Array.isArray(body.messages)) {
    request.log.warn({ contentType: request.headers["content-type"], bodyPreview: JSON.stringify(body)?.slice(0, 500) ?? String(body) }, "Rejected malformed chat completions request");
    reply.status(400).send({ error: { message: "Request body must include model and messages", type: "invalid_request_error" } });
    return undefined;
  }

  // Kimi/Gemini models route to their OpenAI-compatible HTTP endpoints.
  const provider = routeProvider(body.model);
  if (provider) {
    return forwardToProvider(request, reply, body, provider, options);
  }

  const tokens = options.intelligentSwitcher ? (options.accessTokens?.length ? options.accessTokens : [options.accessToken]) : [options.accessToken];
  if (!tokens.length || !tokens[0]) {
    reply.status(403).send({ error: { message: "No active Codex connection found. Link a ChatGPT account under Profiles.", type: "unauthenticated" } });
    return undefined;
  }
  const isStreaming = body.stream === true;

  if (isStreaming) {
    return streamChatCompletion(request, reply, body, tokens[0]);
  }

  for (let i = 0; i < tokens.length; i++) {
    const result = await callCodexBackend(tokens[i], body);
    if (result.status === 200 && result.completion) {
      reply.status(200).send(buildChatCompletion(result.completion, body.model));
      return result.completion.usage ?? undefined;
    }
    if (!retryable(result.status) || i === tokens.length - 1) {
      reply.status(result.status).send(result.errorBody ?? { error: { message: "Upstream request failed", type: "upstream_error" } });
      return undefined;
    }
    request.log.warn({ status: result.status, attempt: i + 1 }, "Retrying request with next Codex profile");
  }
  return undefined;
}

function buildChatCompletion(completion: { content: string; toolCalls: { id: string; name: string; arguments: string }[]; usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null; model: string }, requestedModel: string) {
  const message: Record<string, unknown> = { role: "assistant", content: completion.content || null };
  if (completion.toolCalls.length) {
    message.tool_calls = completion.toolCalls.map((call) => ({ id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } }));
  }
  return {
    id: `chatcmpl-${randomUUID()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: completion.model || requestedModel,
    choices: [{ index: 0, message, finish_reason: completion.toolCalls.length ? "tool_calls" : "stop" }],
    usage: completion.usage ?? undefined,
  };
}

async function streamChatCompletion(request: FastifyRequest, reply: FastifyReply, body: Record<string, unknown>, token: string): Promise<UpstreamUsage | undefined> {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const model = String(body.model);
  let sseStarted = false;
  let sentDelta = false;
  // Chunks are written strictly in order through a promise queue; when the
  // client is slow, the queue awaits the socket drain before the next write so
  // the buffer can't grow without bound.
  let writeQueue: Promise<void> = Promise.resolve();
  const writeChunk = (reply: FastifyReply, payload: unknown): void => {
    writeQueue = writeQueue.then(async () => {
      if (!reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`)) await new Promise<void>((resolve) => reply.raw.once("drain", resolve));
    });
  };

  const startSse = () => {
    if (sseStarted) return;
    sseStarted = true;
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.statusCode = 200;
    writeChunk(reply, { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
  };

  const result = await callCodexBackend(token, body, (delta) => {
    startSse();
    sentDelta = true;
    writeChunk(reply, { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
  });

  if (result.status !== 200 || !result.completion) {
    if (sseStarted) {
      writeChunk(reply, { error: result.errorBody ?? "Upstream request failed" });
      writeQueue = writeQueue.then(() => { reply.raw.write("data: [DONE]\n\n"); reply.raw.end(); });
      return undefined;
    }
    reply.status(result.status).send(result.errorBody ?? { error: { message: "Upstream request failed", type: "upstream_error" } });
    return undefined;
  }

  const { completion } = result;
  startSse();
  // Deltas were suppressed upstream: flush the recovered full content once.
  if (!sentDelta && completion.content) {
    writeChunk(reply, { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: completion.content }, finish_reason: null }] });
  }
  if (completion.toolCalls.length) {
    writeChunk(reply, {
      id, object: "chat.completion.chunk", created, model,
      choices: [{
        index: 0,
        delta: { tool_calls: completion.toolCalls.map((call, i) => ({ index: i, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) },
        finish_reason: null,
      }],
    });
  }
  writeChunk(reply, {
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta: {}, finish_reason: completion.toolCalls.length ? "tool_calls" : "stop" }],
    usage: completion.usage ?? undefined,
  });
  await writeQueue;
  reply.raw.write("data: [DONE]\n\n");
  reply.raw.end();
  request.log.debug({ model }, "Streamed chat completion from Codex backend");
  return completion.usage ?? undefined;
}

/** Legacy passthrough mode for custom upstreams configured with UPSTREAM_BASE_URL. */
async function passthrough(request: FastifyRequest, reply: FastifyReply, normalizedPath: string, options: { accessToken: string; accessTokens?: string[]; intelligentSwitcher?: boolean; upstreamBaseUrl?: string }): Promise<UpstreamUsage | undefined> {
  const baseUrl = options.upstreamBaseUrl;
  const tokens = options.intelligentSwitcher ? (options.accessTokens?.length ? options.accessTokens : [options.accessToken]) : [options.accessToken];
  const upstreamUrl = `${baseUrl}${normalizedPath}`;
  const body = request.body as { stream?: boolean } | undefined;

  if (body?.stream === true) {
    const response = await fetch(upstreamUrl, { method: request.method, headers: { Authorization: `Bearer ${tokens[0]}`, "Content-Type": "application/json" }, body: JSON.stringify(request.body) });
    if (!response.ok) {
      reply.status(response.status).send(await response.json().catch(() => ({ error: "Upstream request failed" })));
      return undefined;
    }
    if (!response.body) {
      reply.status(502).send({ error: "No response body from upstream" });
      return undefined;
    }
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!reply.raw.write(decoder.decode(value, { stream: true }))) await new Promise<void>((resolve) => reply.raw.once("drain", resolve));
      }
    } finally { reader.releaseLock(); reply.raw.end(); }
    // Streaming passthrough forwards raw SSE chunks verbatim, so usage is not parsed here and stays 0.
    return undefined;
  }

  for (let i = 0; i < tokens.length; i++) {
    const response = await fetch(upstreamUrl, { method: request.method, headers: { Authorization: `Bearer ${tokens[i]}`, "Content-Type": "application/json", ...(request.headers["openai-organization"] ? { "OpenAI-Organization": String(request.headers["openai-organization"]) } : {}) }, body: request.method !== "GET" ? JSON.stringify(request.body) : undefined });
    const data = await response.json().catch(() => ({ error: "Invalid upstream response" }));
    if (response.ok || !retryable(response.status) || i === tokens.length - 1) {
      reply.status(response.status).send(data);
      const usage = (data as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
      if (response.ok && typeof usage?.prompt_tokens === "number" && typeof usage?.completion_tokens === "number") {
        return { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens };
      }
      return undefined;
    }
    request.log.warn({ status: response.status, attempt: i + 1 }, "Retrying request with next upstream profile");
  }
  return undefined;
}

/** POST JSON to an upstream, converting network errors into a synthetic 502. */
async function postJson(url: string, key: string, body: unknown): Promise<{ ok: boolean; status: number; data: unknown }> {
  try {
    const response = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { ok: response.ok, status: response.status, data: await response.json().catch(() => ({ error: { message: "Invalid upstream response", type: "upstream_error" } })) };
  } catch (error) {
    return { ok: false, status: 502, data: { error: { message: `Upstream connection failed: ${error instanceof Error ? error.message : String(error)}`, type: "upstream_error" } } };
  }
}

/**
 * Forward a chat/completions request to a Kimi/Gemini OpenAI-compatible
 * endpoint, retrying the next stored key of that provider on retryable errors.
 * OAuth credentials are lazily refreshed; Kimi OAuth tokens call the Kimi Code
 * coding endpoint, API keys call the Moonshot open-platform endpoint.
 */
async function forwardToProvider(request: FastifyRequest, reply: FastifyReply, body: Record<string, unknown>, provider: ProviderId, options: ForwardOptions): Promise<UpstreamUsage | undefined> {
  const candidates = (options.providerKeys ?? []).filter((k) => k.provider === provider);
  const info = PROVIDERS[provider];
  if (!candidates.length) {
    reply.status(403).send({ error: { message: `No active ${info.label} API key. Add one under Profiles.`, type: "unauthenticated" } });
    return undefined;
  }
  const upstreamBody = { ...body, model: stripProviderPrefix(body.model as string) };

  // Throttled last-used write, mirroring the Codex credential heartbeat.
  const touch = (key: ProviderKey) => {
    if (!key.lastUsedAt || Date.now() - key.lastUsedAt.getTime() > 60_000) {
      prisma.providerCredential.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } }).catch((err) => request.log.error({ err }, "Failed to touch provider credential"));
    }
  };

  // Resolve each candidate to a usable access token + the right base URL.
  const resolved: { key: string; baseUrl: string; candidate: ProviderKey }[] = [];
  for (const candidate of candidates) {
    const baseUrl = provider === "kimi"
      ? (candidate.authType === "oauth" ? options.kimiOauthBaseUrl : options.kimiBaseUrl) ?? info.defaultBaseUrl
      : options.geminiBaseUrl ?? info.defaultBaseUrl;
    let key = candidate.key;
    if (candidate.authType === "oauth") {
      try {
        key = await freshProviderAccessToken(candidate, options);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // Only hard-disable on real auth rejections (4xx from the token endpoint);
        // transient network errors must not kill the credential.
        if (/HTTP 4\d\d/.test(message)) {
          request.log.warn({ err: message, id: candidate.id }, "Provider OAuth refresh rejected, disabling credential");
          await prisma.providerCredential.updateMany({ where: { id: candidate.id, revokedAt: null }, data: { status: "disabled" } }).catch(() => { /* best-effort */ });
        } else {
          request.log.warn({ err: message, id: candidate.id }, "Provider OAuth refresh failed transiently, skipping credential this request");
        }
        continue;
      }
    }
    resolved.push({ key, baseUrl, candidate });
  }
  if (!resolved.length) {
    reply.status(403).send({ error: { message: `${info.label} session expired or revoked. Reconnect the account under Profiles.`, type: "unauthenticated" } });
    return undefined;
  }

  // Gemini OAuth tokens only speak the Code Assist protocol, not the
  // OpenAI-compatible endpoint — route them through the translation backend.
  if (provider === "gemini") {
    const oauthResolved = resolved.filter((r) => r.candidate.authType === "oauth");
    if (oauthResolved.length) return geminiOAuthForward(request, reply, body, oauthResolved, touch);
  }

  if (body.stream === true) {
    const first = resolved[0];
    let response: Response;
    try {
      response = await fetch(`${first.baseUrl}/chat/completions`, { method: "POST", headers: { Authorization: `Bearer ${first.key}`, "Content-Type": "application/json" }, body: JSON.stringify(upstreamBody) });
    } catch (error) {
      reply.status(502).send({ error: { message: `Upstream connection failed: ${error instanceof Error ? error.message : String(error)}`, type: "upstream_error" } });
      return undefined;
    }
    touch(first.candidate);
    if (!response.ok) {
      reply.status(response.status).send(await response.json().catch(() => ({ error: { message: `${info.label} upstream request failed`, type: "upstream_error" } })));
      return undefined;
    }
    if (!response.body) {
      reply.status(502).send({ error: { message: `No response body from ${info.label}`, type: "upstream_error" } });
      return undefined;
    }
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!reply.raw.write(decoder.decode(value, { stream: true }))) await new Promise<void>((resolve) => reply.raw.once("drain", resolve));
      }
    } finally { reader.releaseLock(); reply.raw.end(); }
    // Streaming forwards raw SSE chunks verbatim, so usage stays 0 (mirrors passthrough).
    return undefined;
  }

  for (let i = 0; i < resolved.length; i++) {
    const { ok, status, data } = await postJson(`${resolved[i].baseUrl}/chat/completions`, resolved[i].key, upstreamBody);
    if (ok || !retryable(status) || i === resolved.length - 1) {
      if (ok) touch(resolved[i].candidate);
      reply.status(status).send(data);
      const usage = (data as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown } }).usage;
      if (ok && typeof usage?.prompt_tokens === "number" && typeof usage?.completion_tokens === "number") {
        return { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens };
      }
      return undefined;
    }
    request.log.warn({ status, attempt: i + 1, provider }, `Retrying request with next ${info.label} key`);
  }
  return undefined;
}

/** Lazily refresh an OAuth provider credential, returning a usable access token. */
async function freshProviderAccessToken(candidate: ProviderKey, options: ForwardOptions): Promise<string> {
  if (candidate.expiresAt && candidate.expiresAt.getTime() - Date.now() > 60_000) return candidate.key;
  if (!options.tokenEncryptionKey) throw new Error("token encryption key not configured");
  const row = await prisma.providerCredential.findUnique({ where: { id: candidate.id } });
  if (!row || row.revokedAt || row.status !== "active") throw new Error("credential no longer active");
  return freshAccessToken(row, options.tokenEncryptionKey);
}

/**
 * Forward a chat/completions request over Gemini OAuth (Code Assist backend),
 * retrying the next OAuth credential on retryable errors. Mirrors the Codex
 * backend flow in forwardToUpstream/streamChatCompletion.
 */
async function geminiOAuthForward(
  request: FastifyRequest,
  reply: FastifyReply,
  body: Record<string, unknown>,
  resolved: { key: string; candidate: ProviderKey }[],
  touch: (key: ProviderKey) => void,
): Promise<UpstreamUsage | undefined> {
  // Fail fast with a clear message when the account's catalog lacks the model
  // (Google disables models per plan; the relay masks that as a 429).
  const catalog = await getCatalogModels(resolved[0].key, resolved[0].candidate.projectId ?? "");
  if (catalog) {
    const effortRaw = (body.reasoning_effort ?? (body.reasoning as { effort?: unknown } | undefined)?.effort) as string | undefined;
    const wireModel = resolveRuntimeModel(typeof body.model === "string" ? body.model : "", effortRaw);
    if (!catalog.has(wireModel)) {
      const available = [...catalog].filter((id) => !id.startsWith("chat_") && !id.startsWith("tab_")).sort();
      reply.status(404).send({ error: { message: `Model "${body.model}" is not available on this account (disabled by Google or wrong id). Available: ${available.join(", ")}`, type: "invalid_request_error", code: "model_not_available" } });
      return undefined;
    }
  }

  if (body.stream === true) {
    request.log.info({ model: body.model, stream: true, toolCount: Array.isArray(body.tools) ? body.tools.length : 0 }, "Gemini OAuth streaming request");
    return streamGeminiOAuth(request, reply, body, resolved[0].key, resolved[0].candidate.projectId ?? "");
  }

  request.log.info({ model: body.model, stream: false, toolCount: Array.isArray(body.tools) ? body.tools.length : 0 }, "Gemini OAuth non-streaming request");

  // Rate-limited (429) bursts from clients: exponential backoff before giving up.
  // When the relay sends Retry-After, honor the longer of the two waits.
  // With the per-project request queue in gemini-oauth-backend, bursts are
  // already serialised, so these retries handle the residual case where the
  // account is throttled externally (Antigravity desktop app, etc.).
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const BACKOFF_MS = [3000, 8000, 15000, 30000, 45000];
  for (let i = 0; i < resolved.length; i++) {
    let result = await callGeminiBackend(resolved[i].key, resolved[i].candidate.projectId ?? "", body);
    for (let attempt = 0; result.status === 429 && attempt < BACKOFF_MS.length; attempt++) {
      const waitMs = Math.max(BACKOFF_MS[attempt], result.retryAfterMs ?? 0);
      request.log.warn({ attempt: attempt + 1, waitMs }, "Gemini relay rate-limited (429), backing off");
      await sleep(waitMs);
      result = await callGeminiBackend(resolved[i].key, resolved[i].candidate.projectId ?? "", body);
    }
    if (result.status === 200 && result.completion) {
      touch(resolved[i].candidate);
      reply.status(200).send(buildChatCompletion(result.completion, body.model as string));
      return result.completion.usage ?? undefined;
    }
    if (!retryable(result.status) || i === resolved.length - 1) {
      reply.status(result.status).send(result.errorBody ?? { error: { message: "Upstream request failed", type: "upstream_error" } });
      return undefined;
    }
    request.log.warn({ status: result.status, attempt: i + 1 }, "Retrying request with next Gemini OAuth profile");
  }
  return undefined;
}

/** SSE streaming over the Code Assist backend; mirrors streamChatCompletion. */
async function streamGeminiOAuth(request: FastifyRequest, reply: FastifyReply, body: Record<string, unknown>, token: string, projectId: string): Promise<UpstreamUsage | undefined> {
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const model = String(body.model);
  let sseStarted = false;
  let sentDelta = false;
  let writeQueue: Promise<void> = Promise.resolve();
  const writeChunk = (reply: FastifyReply, payload: unknown): void => {
    writeQueue = writeQueue.then(async () => {
      if (!reply.raw.write(`data: ${JSON.stringify(payload)}\n\n`)) await new Promise<void>((resolve) => reply.raw.once("drain", resolve));
    });
  };

  const startSse = () => {
    if (sseStarted) return;
    sseStarted = true;
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    reply.raw.statusCode = 200;
    writeChunk(reply, { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
  };

  // Retry on 429 before any SSE bytes are written (streaming path had no backoff).
  let result = await callGeminiBackend(token, projectId, body, (delta) => {
    startSse();
    sentDelta = true;
    writeChunk(reply, { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
  });
  const STREAM_BACKOFF_MS = [3000, 8000, 15000, 30000, 45000];
  for (let attempt = 0; result.status === 429 && !sseStarted && attempt < STREAM_BACKOFF_MS.length; attempt++) {
    const waitMs = Math.max(STREAM_BACKOFF_MS[attempt], result.retryAfterMs ?? 0);
    request.log.warn({ attempt: attempt + 1, waitMs }, "Gemini relay rate-limited (429), backing off");
    await new Promise((r) => setTimeout(r, waitMs));
    result = await callGeminiBackend(token, projectId, body, (delta) => {
      startSse();
      sentDelta = true;
      writeChunk(reply, { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] });
    });
  }

  if (result.status !== 200 || !result.completion) {
    if (sseStarted) {
      writeChunk(reply, { error: result.errorBody ?? "Upstream request failed" });
      writeQueue = writeQueue.then(() => { reply.raw.write("data: [DONE]\n\n"); reply.raw.end(); });
      return undefined;
    }
    reply.status(result.status).send(result.errorBody ?? { error: { message: "Upstream request failed", type: "upstream_error" } });
    return undefined;
  }

  const { completion } = result;
  startSse();
  if (!sentDelta && completion.content) {
    writeChunk(reply, { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta: { content: completion.content }, finish_reason: null }] });
  }
  if (completion.toolCalls.length) {
    writeChunk(reply, {
      id, object: "chat.completion.chunk", created, model,
      choices: [{
        index: 0,
        delta: { tool_calls: completion.toolCalls.map((call, i) => ({ index: i, id: call.id, type: "function", function: { name: call.name, arguments: call.arguments } })) },
        finish_reason: null,
      }],
    });
  }
  writeChunk(reply, {
    id, object: "chat.completion.chunk", created, model,
    choices: [{ index: 0, delta: {}, finish_reason: completion.toolCalls.length ? "tool_calls" : "stop" }],
    usage: completion.usage ?? undefined,
  });
  await writeQueue;
  reply.raw.write("data: [DONE]\n\n");
  reply.raw.end();
  return completion.usage ?? undefined;
}
