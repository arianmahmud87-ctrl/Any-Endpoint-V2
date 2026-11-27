/**
 * Lazy OAuth refresh for provider credentials.
 *
 * Called by the proxy right before a request when an OAuth credential is at
 * or near expiry. A single-flight map per credential id prevents a thundering
 * herd of refresh calls when several requests arrive at once.
 */

import { prisma } from "../db/client.js";
import { encryptToken, decryptToken } from "../utils/encryption.js";
import type { ProviderCredential } from "@prisma/client";
import { refreshKimiToken } from "./kimi-oauth.js";
import { refreshGeminiToken } from "./gemini-oauth.js";

const inflight = new Map<string, Promise<string>>();

/** Refresh threshold: treat tokens expiring within 60s as expired. */
const REFRESH_WINDOW_MS = 60_000;

async function refreshAndStore(credential: ProviderCredential, tokenEncryptionKey: string): Promise<string> {
  const refreshToken = decryptToken(credential.refreshToken!, tokenEncryptionKey);
  const tokens = credential.provider === "kimi"
    ? await refreshKimiToken(refreshToken)
    : await refreshGeminiToken(refreshToken);

  await prisma.providerCredential.update({
    where: { id: credential.id },
    data: {
      apiKey: encryptToken(tokens.accessToken, tokenEncryptionKey),
      refreshToken: encryptToken(tokens.refreshToken, tokenEncryptionKey),
      ...(tokens.idToken ? { idToken: encryptToken(tokens.idToken, tokenEncryptionKey) } : {}),
      expiresAt: tokens.expiresAt,
    },
  });
  return tokens.accessToken;
}

/**
 * Return a usable access token for the credential, refreshing it first when
 * needed. Throws when the refresh fails (caller should surface "reconnect").
 */
export async function freshAccessToken(credential: ProviderCredential, tokenEncryptionKey: string): Promise<string> {
  if (credential.authType !== "oauth") {
    return decryptToken(credential.apiKey, tokenEncryptionKey);
  }
  const expiringSoon = !credential.expiresAt || credential.expiresAt.getTime() - Date.now() < REFRESH_WINDOW_MS;
  if (!expiringSoon) {
    return decryptToken(credential.apiKey, tokenEncryptionKey);
  }
  const existing = inflight.get(credential.id);
  if (existing) return existing;
  const task = refreshAndStore(credential, tokenEncryptionKey).finally(() => inflight.delete(credential.id));
  inflight.set(credential.id, task);
  return task;
}
