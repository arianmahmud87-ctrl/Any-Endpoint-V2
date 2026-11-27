/**
 * Non-Codex upstream providers (Kimi/Moonshot, Gemini).
 *
 * Both expose OpenAI-compatible HTTP endpoints authenticated with API keys
 * (no OAuth device-code flow like ChatGPT/Codex), so they are integrated as
 * encrypted API-key credentials. Requests are routed to a provider by model
 * prefix; anything else keeps going to the Codex ChatGPT backend.
 */

export type ProviderId = "kimi" | "gemini";

export interface ProviderInfo {
  id: ProviderId;
  label: string;
  /** Default OpenAI-compatible base URL; overridable via env in config.ts. */
  defaultBaseUrl: string;
  /** Fallback model list for /v1/models when the upstream list is unreachable (API-key auth). */
  fallbackModels: string[];
  /** Fallback list for OAuth subscription credentials (Kimi Code, Gemini Code Assist). */
  oauthFallbackModels?: string[];
  /** Loose API-key shape check for import-time validation feedback. */
  keyPrefix: string;
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  kimi: {
    id: "kimi",
    label: "Kimi (Moonshot AI)",
    defaultBaseUrl: "https://api.moonshot.ai/v1",
    fallbackModels: ["kimi-k2-0905-preview", "kimi-k2-turbo-preview", "kimi-latest", "moonshot-v1-8k", "moonshot-v1-32k", "moonshot-v1-128k"],
    oauthFallbackModels: ["kimi-for-coding", "kimi-for-coding-highspeed", "k3", "k3-256k", "k3.1-pro", "k3.1-pro-highspeed"],
    keyPrefix: "sk-",
  },
  gemini: {
    id: "gemini",
    label: "Gemini (Google AI)",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    fallbackModels: ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite", "gemini-2.0-flash"],
    oauthFallbackModels: ["gemini-3.8-flash", "gemini-3-flash", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-2.5-pro", "gemini-2.5-flash", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b"],
    keyPrefix: "AIza",
  },
};

/** Fallback model ids for a credential, by auth type. */
export function fallbackModelsFor(provider: ProviderId, authType: string): string[] {
  return authType === "oauth" ? (PROVIDERS[provider].oauthFallbackModels ?? PROVIDERS[provider].fallbackModels) : PROVIDERS[provider].fallbackModels;
}

export function isProviderId(value: unknown): value is ProviderId {
  return value === "kimi" || value === "gemini";
}

/** "kimi" | "gemini" | null, based on the requested model id. */
export function routeProvider(model: string): ProviderId | null {
  const m = model.toLowerCase();
  if (m.startsWith("gemini/") || m.startsWith("gemini-") || m.startsWith("google/gemini-")) return "gemini";
  // Antigravity also serves Claude and GPT-OSS models through the same OAuth credential.
  if (m.startsWith("claude") || m.startsWith("gpt-oss")) return "gemini";
  if (m.startsWith("kimi") || m.startsWith("moonshot")) return "kimi";
  // Kimi Code model ids carry no prefix: k3, k3.1-pro, k3-256k, k2.7-code-highspeed, …
  if (/^k[2-9]([._-]|$)/.test(m)) return "kimi";
  return null;
}

/** Strip an optional provider prefix ("kimi/…", "google/…") before forwarding upstream. */
export function stripProviderPrefix(model: string): string {
  const m = model.toLowerCase();
  for (const prefix of ["google/", "gemini/", "kimi/", "moonshot/"]) {
    if (m.startsWith(prefix)) return model.slice(prefix.length);
  }
  return model;
}
