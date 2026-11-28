/**
 * Gemini Code Assist / Antigravity OAuth transport.
 *
 * Access tokens from the Antigravity CLI OAuth flow (see
 * src/providers/gemini-oauth.ts) only work against the Code Assist backend,
 * the same endpoint the official clients use. The relay enforces three
 * things that are easy to miss (reverse-engineered from the agy binary and
 * the public hermes-antigravity / pi-antigravity implementations):
 *
 *   1. Fingerprint: requests must carry the official CLI User-Agent, or the
 *      relay answers 429/blocks.
 *   2. Endpoint: the production relay is daily-cloudcode-pa.googleapis.com
 *      (cloudcode-pa.googleapis.com kept as fallback).
 *   3. Model ids: bare public ids hit the wrong quota bucket; the runtime
 *      ids carry the effort suffix (gemini-3.8-flash-low/medium/high).
 *
 * The request envelope is { project, model, request, requestType: "agent",
 * userAgent: "antigravity", requestId } — Code Assist rejects the bare
 * genai shape. This module accepts OpenAI chat/completions payloads and
 * translates both ways.
 *
 * Rate-limit mitigation: the relay applies dynamic per-account throttling
 * that is especially aggressive when payloads are large (many tools) or
 * requests arrive in rapid succession (VS Code agent mode fires request →
 * tool calls → tool results → request in tight loops).  To avoid starving
 * the account we:
 *   • Serialise all requests through a per-account queue so at most one
 *     in-flight request hits the relay at a time.
 *   • Enforce a minimum inter-request gap (configurable, default 1.5 s).
 *   • Cap the number of tool declarations forwarded to the relay (default
 *     64) since VS Code can send 135+; excess tools are truncated with a
 *     note to the model.
 *   • Parse the relay's Retry-After header (when present) for smarter
 *     backoff timing.
 */

import { randomUUID } from "crypto";

const ENDPOINTS = (process.env.GEMINI_CODE_ASSIST_URLS || "https://daily-cloudcode-pa.googleapis.com,https://cloudcode-pa.googleapis.com")
  .split(",").map((s) => s.trim()).filter(Boolean);
const WIRE_VERSION = process.env.GEMINI_WIRE_VERSION || "1.3.3";
const WIRE_BUILD = process.env.GEMINI_WIRE_BUILD || "996823801";
export const ANTIGRAVITY_USER_AGENT = `antigravity/cli/${WIRE_VERSION} (aidev_client; os_type=linux; arch=amd64; cl=${WIRE_BUILD}; auth_method=consumer)`;

/**
 * Maximum tool declarations sent to the relay.  VS Code agent mode injects
 * 100-135 built-in tools; the relay penalises large payloads during
 * congested windows.  We keep the first MAX_TOOLS; the rest are listed by
 * name in a system-instruction note so the model still knows they exist.
 */
const MAX_TOOLS = Number(process.env.GEMINI_MAX_TOOLS ?? 64);

/**
 * Minimum milliseconds between successive requests to the relay (per
 * project).  Keeps burst-mode VS Code sessions (request → tool calls →
 * tool results → request) from firing faster than the relay's per-minute
 * sliding window allows.
 */
const MIN_GAP_MS = Number(process.env.GEMINI_MIN_GAP_MS ?? 1500);

// ─── Per-project request queue ───────────────────────────────────────
// Serialises relay requests so at most one is in-flight per account.
// This prevents VS Code's rapid-fire agent loops from exceeding the
// relay's per-minute bucket.
const projectQueues = new Map<string, Promise<void>>();
let lastRequestTimestamp = 0;

async function enqueue<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = projectQueues.get(projectId) ?? Promise.resolve();
  let resolve!: () => void;
  const gate = new Promise<void>((r) => { resolve = r; });
  projectQueues.set(projectId, gate);

  // Wait for the previous request to finish.
  await prev.catch(() => { /* swallow — the previous caller handled it */ });

  // Enforce minimum inter-request gap.
  const elapsed = Date.now() - lastRequestTimestamp;
  if (elapsed < MIN_GAP_MS) {
    await new Promise((r) => setTimeout(r, MIN_GAP_MS - elapsed));
  }

  try {
    lastRequestTimestamp = Date.now();
    return await fn();
  } finally {
    lastRequestTimestamp = Date.now();
    resolve();
    // Clean up the map entry if no one else queued behind us.
    if (projectQueues.get(projectId) === gate) projectQueues.delete(projectId);
  }
}

export interface GeminiCallResult {
  status: number;
  errorBody?: unknown;
  /** Hint from the relay's Retry-After header (milliseconds). */
  retryAfterMs?: number;
  completion?: {
    content: string;
    toolCalls: { id: string; name: string; arguments: string }[];
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | null;
    model: string;
  };
}

interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[];
  tool_call_id?: string;
  name?: string;
}

/** Public model id + reasoning effort -> the runtime id the relay expects. */
const RUNTIME_ROUTING: Record<string, { off: string; low: string; medium: string; high: string }> = {
  "gemini-3.8-flash": { off: "gemini-3.8-flash-low", low: "gemini-3.8-flash-low", medium: "gemini-3.8-flash-medium", high: "gemini-3.8-flash-high" },
  "gemini-3.7-flash": { off: "gemini-3.7-flash-low", low: "gemini-3.7-flash-low", medium: "gemini-3.7-flash-medium", high: "gemini-3.7-flash-high" },
  "gpt-oss-120b": { off: "gpt-oss-120b-medium", low: "gpt-oss-120b-medium", medium: "gpt-oss-120b-medium", high: "gpt-oss-120b-medium" },
};

export function resolveRuntimeModel(model: string, effortRaw?: string): string {
  const routing = RUNTIME_ROUTING[model];
  if (!routing) return model;
  const effort = (effortRaw ?? "").toLowerCase();
  if (["medium"].includes(effort)) return routing.medium;
  if (["high", "xhigh", "extra-high", "ultra", "max"].includes(effort)) return routing.high;
  if (["low", "minimal", "light"].includes(effort)) return routing.low;
  return routing.off;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (part && typeof part === "object" && (part as { type?: string }).type === "text") return String((part as { text?: string }).text ?? "");
      return "";
    }).join("\n");
  }
  return "";
}

/** Fetch remote image_url parts and rewrite them as data: URLs (base64 inlineData). */
async function inlineRemoteImages(messages: ChatMessage[]): Promise<ChatMessage[]> {
  const out: ChatMessage[] = [];
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) { out.push(msg); continue; }
    const parts: unknown[] = [];
    for (const item of msg.content) {
      const url = item && typeof item === "object" ? String((item as { image_url?: { url?: unknown } }).image_url?.url ?? "") : "";
      if (typeof url === "string" && url.startsWith("http")) {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
          const buf = await res.arrayBuffer();
          if (res.ok && buf.byteLength > 0 && buf.byteLength <= 7 * 1024 * 1024) {
            const mime = (res.headers.get("content-type") ?? "image/png").split(";")[0];
            parts.push({ type: "image_url", image_url: { url: `data:${mime};base64,${Buffer.from(buf).toString("base64")}` } });
            continue;
          }
        } catch { /* fall through: keep the original part */ }
      }
      parts.push(item);
    }
    out.push({ ...msg, content: parts });
  }
  return out;
}

/** OpenAI message content -> Gemini content parts (text + inline images). */
function contentPartsOf(content: unknown): Record<string, unknown>[] {
  if (typeof content === "string") return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: Record<string, unknown>[] = [];
  for (const item of content) {
    if (typeof item === "string") { if (item) parts.push({ text: item }); continue; }
    if (!item || typeof item !== "object") continue;
    const it = item as Record<string, unknown>;
    if (it.type === "text" && typeof it.text === "string" && it.text) {
      parts.push({ text: it.text });
    } else if (it.type === "image_url") {
      const url = String((it.image_url as { url?: unknown } | undefined)?.url ?? "");
      if (url.startsWith("data:")) {
        const splitAt = url.indexOf(";base64,");
        if (splitAt > 0) parts.push({ inlineData: { mimeType: url.slice(5, splitAt), data: url.slice(splitAt + 8) } });
      } else if (url) {
        parts.push({ fileData: { fileUri: url, mimeType: "image/png" } });
      }
    }
  }
  return parts;
}

/** Keys of a plain JSON Schema that the relay's protobuf gateway accepts. */
const JSON_SCHEMA_KEYS = new Set([
  "type", "description", "properties", "items", "enum", "additionalProperties",
  "format", "pattern", "minLength", "maxLength", "minimum", "maximum", "anyOf", "oneOf",
  "allOf", "not", "$ref", "default", "title", "nullable", "exclusiveMinimum",
  "exclusiveMaximum", "multipleOf", "minItems", "maxItems", "uniqueItems", "const",
]);

/** Strip vendor extensions (e.g. VS Code MCP's x-mcp-header) from tool schemas. */
function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (!JSON_SCHEMA_KEYS.has(key)) continue;
    out[key] = sanitizeSchema(value);
  }
  return out;
}

/** Translate an OpenAI chat/completions body into a Code Assist request body. */
export function chatToCodeAssist(chatBody: Record<string, unknown>, projectId: string): Record<string, unknown> {
  const messages = Array.isArray(chatBody.messages) ? (chatBody.messages as ChatMessage[]) : [];
  const contents: Record<string, unknown>[] = [];
  let systemInstruction: string | undefined;

  for (const msg of messages) {
    if (msg.role === "system" || msg.role === "developer") {
      const text = textOf(msg.content);
      if (text) systemInstruction = systemInstruction ? `${systemInstruction}\n\n${text}` : text;
      continue;
    }
    if (msg.role === "tool") {
      let response: unknown = textOf(msg.content);
      try { response = JSON.parse(textOf(msg.content)); } catch { /* keep text */ }
      contents.push({ role: "user", parts: [{ functionResponse: { name: msg.name ?? "tool", response } }] });
      continue;
    }
    if (msg.role === "assistant") {
      const parts: Record<string, unknown>[] = [];
      const text = textOf(msg.content);
      if (text) parts.push({ text });
      for (const call of msg.tool_calls ?? []) {
        let args: unknown = {};
        try { args = JSON.parse(call.function?.arguments ?? "{}"); } catch { args = {}; }
        parts.push({ functionCall: { name: call.function?.name ?? "", args } });
      }
      if (parts.length) contents.push({ role: "model", parts });
      continue;
    }
    // user (and anything else) as input message — text and images both pass through
    const parts = contentPartsOf(msg.content);
    if (parts.length) contents.push({ role: "user", parts });
  }

  const generationConfig: Record<string, unknown> = {};
  if (typeof chatBody.temperature === "number") generationConfig.temperature = chatBody.temperature;
  if (typeof chatBody.top_p === "number") generationConfig.topP = chatBody.top_p;
  const maxTokens = chatBody.max_tokens ?? chatBody.max_completion_tokens;
  if (typeof maxTokens === "number") generationConfig.maxOutputTokens = maxTokens;

  const request: Record<string, unknown> = { contents };
  if (systemInstruction) request.systemInstruction = { parts: [{ text: systemInstruction }] };
  if (Object.keys(generationConfig).length) request.generationConfig = generationConfig;
  if (Array.isArray(chatBody.tools) && chatBody.tools.length) {
    const allTools = chatBody.tools as Record<string, unknown>[];
    const toSend = allTools.slice(0, MAX_TOOLS);
    const dropped = allTools.slice(MAX_TOOLS);

    request.tools = [{ functionDeclarations: toSend.map((tool) => {
      const fn = (tool.function ?? {}) as Record<string, unknown>;
      return { name: fn.name, description: fn.description, parameters: fn.parameters ? sanitizeSchema(fn.parameters) : { type: "object" } };
    }) }];

    // When tools were capped, tell the model about the extras so it can
    // still request them by name (the proxy will pass the call back to
    // the client which owns the tool).  Appended to system instruction
    // to avoid growing the user-turn context.
    if (dropped.length) {
      const names = dropped.map((t) => ((t.function as Record<string, unknown> | undefined)?.name as string) ?? "?").join(", ");
      const note = `\n\n[Note: ${dropped.length} additional tools are available but not listed above due to payload limits: ${names}. You may still call them by name.]`;
      if (request.systemInstruction) {
        const si = request.systemInstruction as { parts: { text: string }[] };
        si.parts[0].text += note;
      } else {
        request.systemInstruction = { parts: [{ text: note.trimStart() }] };
      }
    }
  }

  const effortRaw = (chatBody.reasoning_effort ?? (chatBody.reasoning as { effort?: unknown } | undefined)?.effort) as string | undefined;
  const model = resolveRuntimeModel(typeof chatBody.model === "string" ? chatBody.model : "", effortRaw);

  return {
    project: projectId,
    model,
    request,
    requestType: "agent",
    userAgent: "antigravity",
    requestId: `${randomUUID()}-1`,
  };
}

interface CaPart { text?: string; functionCall?: { name?: string; args?: unknown } }
interface CaResponse {
  response?: {
    candidates?: { content?: { parts?: CaPart[]; role?: string }; finishReason?: string }[];
    usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    modelVersion?: string;
  };
  error?: { code?: number; message?: string; status?: string };
}

function toOpenAiError(status: number, message: string, code?: string): unknown {
  return { error: { message, type: code ?? "upstream_error", code: code ?? null } };
}

function extractCompletion(data: CaResponse, model: string): NonNullable<GeminiCallResult["completion"]> {
  const candidate = data.response?.candidates?.[0];
  const contentParts: string[] = [];
  const toolCalls: { id: string; name: string; arguments: string }[] = [];
  for (const part of candidate?.content?.parts ?? []) {
    if (typeof part.text === "string") contentParts.push(part.text);
    if (part.functionCall?.name) {
      toolCalls.push({ id: `call_${randomUUID()}`, name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) });
    }
  }
  const usage = data.response?.usageMetadata;
  return {
    content: contentParts.join(""),
    toolCalls,
    usage: usage ? {
      prompt_tokens: usage.promptTokenCount ?? 0,
      completion_tokens: usage.candidatesTokenCount ?? 0,
      total_tokens: usage.totalTokenCount ?? (usage.promptTokenCount ?? 0) + (usage.candidatesTokenCount ?? 0),
    } : null,
    model: data.response?.modelVersion || model,
  };
}

async function errorBodyOf(response: Response): Promise<{ body: unknown; retryAfterMs?: number }> {
  const data = await response.json().catch(() => null) as CaResponse | null;
  const status = data?.error?.code ?? response.status;
  const body = toOpenAiError(status >= 400 ? status : 502, data?.error?.message ?? `Gemini Code Assist error: HTTP ${response.status}`, data?.error?.status);
  // Parse Retry-After (seconds or HTTP-date) for smarter backoff on 429.
  let retryAfterMs: number | undefined;
  const ra = response.headers.get("retry-after");
  if (ra) {
    const secs = Number(ra);
    retryAfterMs = Number.isFinite(secs) ? secs * 1000 : undefined;
    if (!retryAfterMs) {
      const date = Date.parse(ra);
      if (Number.isFinite(date)) retryAfterMs = Math.max(0, date - Date.now());
    }
  }
  return { body, retryAfterMs };
}

/** Cached account model catalog (fetchAvailableModels), 5-minute TTL. */
let catalogCache: { models: Set<string>; fetchedAt: number } | null = null;

/** Available model ids for the account, or null when the catalog can't be fetched. */
export async function getCatalogModels(token: string, projectId: string): Promise<Set<string> | null> {
  if (catalogCache && Date.now() - catalogCache.fetchedAt < 300_000) return catalogCache.models;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": ANTIGRAVITY_USER_AGENT };
  for (const base of ENDPOINTS) {
    try {
      const res = await fetch(`${base}/v1internal:fetchAvailableModels`, { method: "POST", headers, body: JSON.stringify({ project: projectId }), signal: AbortSignal.timeout(10_000) });
      if (!res.ok) continue;
      const data = await res.json() as { models?: Record<string, unknown> };
      const ids = new Set(Object.keys(data.models ?? {}).filter((id) => !id.endsWith("-disabled") && !id.endsWith("-tiered")));
      catalogCache = { models: ids, fetchedAt: Date.now() };
      return ids;
    } catch { /* try the next relay */ }
  }
  return null;
}

/**
 * Run one chat/completions request against the Code Assist backend, trying
 * the relay list in order on connection-level failures.
 * `onTextDelta` is invoked with each streamed text delta (for SSE pass-through).
 *
 * All calls go through the per-project queue so VS Code's rapid-fire agent
 * loops don't burst more than one request at a time.
 */
export async function callGeminiBackend(
  accessToken: string,
  projectId: string,
  chatBody: Record<string, unknown>,
  onTextDelta?: (delta: string) => void
): Promise<GeminiCallResult> {
  return enqueue(projectId, () => callGeminiBackendInner(accessToken, projectId, chatBody, onTextDelta));
}

async function callGeminiBackendInner(
  accessToken: string,
  projectId: string,
  chatBody: Record<string, unknown>,
  onTextDelta?: (delta: string) => void
): Promise<GeminiCallResult> {
  const model = typeof chatBody.model === "string" ? chatBody.model : "";
  const preparedBody = Array.isArray(chatBody.messages)
    ? { ...chatBody, messages: await inlineRemoteImages(chatBody.messages as ChatMessage[]) }
    : chatBody;
  const body = JSON.stringify(chatToCodeAssist(preparedBody, projectId));
  const headers = { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", "User-Agent": ANTIGRAVITY_USER_AGENT };
  const action = chatBody.stream === true ? "streamGenerateContent?alt=sse" : "generateContent";
  const streaming = chatBody.stream === true;

  let lastError: GeminiCallResult = { status: 502, errorBody: toOpenAiError(502, "Gemini Code Assist unreachable") };
  for (const base of ENDPOINTS) {
    const result = await callOnce(`${base}/v1internal:${action}`, headers, body, model, streaming, onTextDelta);
    // Retry the next relay only on connection-level failures, not API errors.
    if (result.status !== 502 || !result.errorBody) return result;
    lastError = result;
  }
  return lastError;
}

async function callOnce(
  url: string,
  headers: Record<string, string>,
  body: string,
  model: string,
  streaming: boolean,
  onTextDelta?: (delta: string) => void
): Promise<GeminiCallResult> {
  if (streaming) {
    try {
      const response = await fetch(url, { method: "POST", headers, body });
      if (!response.ok || !response.body) {
        const err = await errorBodyOf(response);
        return { status: response.status, errorBody: err.body, retryAfterMs: err.retryAfterMs };
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let last: CaResponse = {};
      const contentParts: string[] = [];
      const toolCalls = new Map<string, { id: string; name: string; arguments: string }>();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx: number;
        while ((idx = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, idx).trim();
          buffer = buffer.slice(idx + 1);
          if (!line.startsWith("data:")) continue;
          let event: CaResponse;
          try { event = JSON.parse(line.slice(5).trim()) as CaResponse; } catch { continue; }
          last = event;
          for (const part of event.response?.candidates?.[0]?.content?.parts ?? []) {
            if (typeof part.text === "string") {
              contentParts.push(part.text);
              onTextDelta?.(part.text);
            }
            if (part.functionCall?.name) {
              const id = `call_${randomUUID()}`;
              toolCalls.set(id, { id, name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) });
            }
          }
        }
      }
      const completion = extractCompletion(last, model);
      return { status: 200, completion: { ...completion, content: contentParts.join(""), toolCalls: [...toolCalls.values()] } };
    } catch (error) {
      return { status: 502, errorBody: toOpenAiError(502, `Gemini Code Assist connection failed: ${error instanceof Error ? error.message : String(error)}`) };
    }
  }

  try {
    const response = await fetch(url, { method: "POST", headers, body });
    if (!response.ok) {
      const err = await errorBodyOf(response);
      return { status: response.status, errorBody: err.body, retryAfterMs: err.retryAfterMs };
    }
    const data = await response.json() as CaResponse;
    return { status: 200, completion: extractCompletion(data, model) };
  } catch (error) {
    return { status: 502, errorBody: toOpenAiError(502, `Gemini Code Assist connection failed: ${error instanceof Error ? error.message : String(error)}`) };
  }
}
