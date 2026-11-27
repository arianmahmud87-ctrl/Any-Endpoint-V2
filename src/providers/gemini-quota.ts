/**
 * Live Antigravity quota lookup for a Gemini OAuth credential.
 *
 * Calls the Code Assist relay's fetchAvailableModels (same fingerprint as
 * the proxy transport) and returns per-model remaining fractions and reset
 * times — the same numbers the Antigravity app shows.
 */

import type { ProviderCredential } from "@prisma/client";
import { freshAccessToken } from "./refresh.js";
import { ANTIGRAVITY_USER_AGENT } from "../proxy/gemini-oauth-backend.js";

export interface GeminiModelQuota {
  id: string;
  displayName: string | null;
  remainingFraction: number | null;
  resetTime: string | null;
}

export interface GeminiQuotaResult {
  models: GeminiModelQuota[];
  planLabel: string | null;
}

interface FetchAvailableModelsResponse {
  models?: Record<string, {
    displayName?: string;
    isInternal?: boolean;
    quotaInfo?: { remainingFraction?: number; resetTime?: string };
  }>;
}

export async function fetchGeminiQuota(
  credential: ProviderCredential,
  tokenEncryptionKey: string,
  baseUrl: string
): Promise<GeminiQuotaResult> {
  const token = await freshAccessToken(credential, tokenEncryptionKey);
  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    "User-Agent": ANTIGRAVITY_USER_AGENT,
  };

  const res = await fetch(`${baseUrl}/v1internal:fetchAvailableModels`, {
    method: "POST",
    headers,
    body: JSON.stringify({ project: credential.projectId ?? "" }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Quota fetch failed: HTTP ${res.status}`);
  const data = await res.json() as FetchAvailableModelsResponse;

  const models: GeminiModelQuota[] = [];
  for (const [id, m] of Object.entries(data.models ?? {})) {
    if (m.isInternal || id.endsWith("-disabled") || id.endsWith("-tiered") || id.startsWith("chat_") || id.startsWith("tab_")) continue;
    if (!m.quotaInfo) continue;
    models.push({
      id,
      displayName: m.displayName ?? null,
      remainingFraction: typeof m.quotaInfo.remainingFraction === "number" ? m.quotaInfo.remainingFraction : null,
      resetTime: typeof m.quotaInfo.resetTime === "string" ? m.quotaInfo.resetTime : null,
    });
  }
  models.sort((a, b) => (a.remainingFraction ?? 1) - (b.remainingFraction ?? 1));

  // Plan/tier label, best-effort.
  let planLabel: string | null = null;
  try {
    const tierRes = await fetch(`${baseUrl}/v1internal:loadCodeAssist`, { method: "POST", headers, body: JSON.stringify({ metadata: {} }) });
    if (tierRes.ok) {
      const tier = await tierRes.json() as { currentTier?: { name?: string }; paidTier?: { name?: string } };
      planLabel = tier.paidTier?.name ?? tier.currentTier?.name ?? null;
    }
  } catch { /* plan label is cosmetic */ }

  return { models, planLabel };
}
