/**
 * Kimi Code (Moonshot) OAuth — device-code flow.
 *
 * Mirrors the official kimi-cli implementation (MoonshotAI/kimi-cli,
 * src/kimi_cli/auth/oauth.py): device authorization + token polling against
 * https://auth.kimi.com, then the OpenAI-compatible coding endpoint at
 * https://api.kimi.com/coding/v1 with the resulting Bearer token.
 */

import { randomUUID } from "crypto";

const OAUTH_HOST = process.env.KIMI_OAUTH_HOST || "https://auth.kimi.com";
const CLIENT_ID = process.env.KIMI_OAUTH_CLIENT_ID || "17e5f671-d194-4dfb-9706-5516cb48c098";

// One stable device id per server, like kimi-cli's ~/.kimi/device_id.
const DEVICE_ID = randomUUID().replace(/-/g, "");

export interface KimiDeviceAuthorization {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  interval: number;
  expiresAt: Date;
}

export interface KimiOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scope: string;
  idToken?: string;
}

function commonHeaders(): Record<string, string> {
  return {
    "X-Msh-Platform": "kimi_cli",
    "X-Msh-Version": "1.0.0",
    "X-Msh-Device-Name": "myproxy",
    "X-Msh-Device-Model": "server",
    "X-Msh-Os-Version": "linux",
    "X-Msh-Device-Id": DEVICE_ID,
  };
}

/** Step 1: request a device code. */
export async function requestKimiDeviceAuthorization(): Promise<KimiDeviceAuthorization> {
  const response = await fetch(`${OAUTH_HOST}/api/oauth/device_authorization`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...commonHeaders() },
    body: new URLSearchParams({ client_id: CLIENT_ID }),
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(`Kimi device authorization failed: HTTP ${response.status}`);
  if (typeof data.user_code !== "string" || typeof data.device_code !== "string") throw new Error("Kimi device authorization returned an unexpected response");
  return {
    deviceCode: data.device_code,
    userCode: data.user_code,
    verificationUrl: typeof data.verification_uri_complete === "string" && data.verification_uri_complete ? data.verification_uri_complete : String(data.verification_uri ?? "https://www.kimi.com/device"),
    interval: typeof data.interval === "number" && data.interval > 0 ? data.interval : 5,
    expiresAt: new Date(Date.now() + (typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 900) * 1000),
  };
}

/**
 * Step 2: poll once for the token. Returns tokens when the user approved,
 * null while still pending, throws on expiry/fatal errors.
 */
export async function pollKimiDeviceToken(deviceCode: string): Promise<KimiOAuthTokens | null> {
  const response = await fetch(`${OAUTH_HOST}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...commonHeaders() },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (response.ok && typeof data.access_token === "string" && typeof data.refresh_token === "string") {
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      expiresAt: new Date(Date.now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000),
      scope: String(data.scope ?? ""),
    };
  }
  const error = String(data.error ?? "");
  if (error === "expired_token") throw new Error("Kimi device code expired");
  if (response.status >= 500) throw new Error(`Kimi token polling failed: HTTP ${response.status}`);
  // authorization_pending and friends: keep waiting.
  return null;
}

/** Refresh an OAuth access token (kimi-cli's refresh_token grant). */
export async function refreshKimiToken(refreshToken: string): Promise<KimiOAuthTokens> {
  const response = await fetch(`${OAUTH_HOST}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...commonHeaders() },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || typeof data.access_token !== "string" || typeof data.refresh_token !== "string") {
    throw new Error(`Kimi token refresh failed: HTTP ${response.status}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: new Date(Date.now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000),
    scope: String(data.scope ?? ""),
  };
}
