/**
 * Gemini (Google AI) OAuth — authorization-code flow with PKCE.
 *
 * Uses the public "installed app" OAuth client of Google's Antigravity CLI
 * (agy, the renamed Gemini CLI). Unlike the old Gemini CLI client, its
 * redirect is a real page: after consent the browser lands on
 * https://antigravity.google/oauth-callback?code=… which displays the code —
 * the user pastes that URL (or just the code) back into the dashboard and the
 * server exchanges it here. Token refresh keeps working in the background.
 */

import { createHash, randomBytes } from "crypto";

const CLIENT_ID = process.env.GEMINI_OAUTH_CLIENT_ID || "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
const CLIENT_SECRET = process.env.GEMINI_OAUTH_CLIENT_SECRET || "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";
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
];
export const GEMINI_WEB_REDIRECT = "https://antigravity.google/oauth-callback";

export interface GeminiPkce {
  state: string;
  codeVerifier: string;
  authUrl: string;
}

export interface GeminiOAuthTokens {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
  expiresAt: Date;
  email?: string;
}

function base64url(buf: Buffer): string {
  return buf.toString("base64url");
}

/** Step 1: build the consent URL with PKCE. */
export function buildGeminiAuthUrl(): GeminiPkce {
  const codeVerifier = base64url(randomBytes(32));
  const codeChallenge = base64url(createHash("sha256").update(codeVerifier).digest());
  const state = base64url(randomBytes(24));
  const authUrl = `${AUTH_URL}?${new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: GEMINI_WEB_REDIRECT,
    response_type: "code",
    scope: SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  })}`;
  return { state, codeVerifier, authUrl };
}

/** Extract code + state from the pasted antigravity callback URL (or a bare query/code). */
export function parseGeminiRedirectUrl(raw: string): { code: string; state?: string } {
  const input = raw.trim();
  let code: string | null = null;
  let state: string | null = null;
  try {
    const parsed = new URL(input);
    const pathOk = parsed.pathname === "/oauth-callback" || parsed.pathname === "/oauth2callback";
    if (!pathOk) throw new Error("The pasted URL is not the Google redirect (expected …/oauth-callback?code=…).");
    code = parsed.searchParams.get("code");
    state = parsed.searchParams.get("state");
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("The pasted URL")) throw error;
    // Bare query string, e.g. "code=…&state=…" copied without the URL part.
    const params = new URLSearchParams(input.replace(/^[?&]+/, ""));
    code = params.get("code");
    state = params.get("state");
    // Or just the raw authorization code itself (the antigravity page displays it).
    if (!code && /^[0-9][/0-9A-Za-z_-]{10,}$/.test(input)) code = input;
  }
  if (!code) throw new Error("The pasted text is missing the authorization code. Copy the FULL URL from the address bar (or just the code shown on the page).");
  return { code, state: state ?? undefined };
}

async function fetchUserEmail(accessToken: string): Promise<string | undefined> {
  try {
    const res = await fetch(USERINFO_URL, { headers: { Authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return undefined;
    const data = await res.json() as { email?: unknown };
    return typeof data.email === "string" ? data.email : undefined;
  } catch {
    return undefined;
  }
}

/** Step 2: exchange the pasted authorization code for tokens. */
export async function exchangeGeminiCode(code: string, codeVerifier: string): Promise<GeminiOAuthTokens> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: GEMINI_WEB_REDIRECT,
      grant_type: "authorization_code",
      code_verifier: codeVerifier,
    }),
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || typeof data.access_token !== "string") {
    throw new Error(`Gemini token exchange failed: ${String(data.error_description ?? data.error ?? `HTTP ${response.status}`)}`);
  }
  if (typeof data.refresh_token !== "string") throw new Error("Gemini did not return a refresh token. Revoke the app's access at myaccount.google.com/permissions and reconnect.");
  const email = await fetchUserEmail(data.access_token);
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    idToken: typeof data.id_token === "string" ? data.id_token : undefined,
    expiresAt: new Date(Date.now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000),
    email,
  };
}

/** Refresh an OAuth access token. */
export async function refreshGeminiToken(refreshToken: string): Promise<GeminiOAuthTokens> {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
  });
  const data = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok || typeof data.access_token !== "string") {
    throw new Error(`Gemini token refresh failed: HTTP ${response.status}`);
  }
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" ? data.refresh_token : refreshToken,
    idToken: typeof data.id_token === "string" ? data.id_token : undefined,
    expiresAt: new Date(Date.now() + (typeof data.expires_in === "number" ? data.expires_in : 3600) * 1000),
  };
}

/** Decode the email claim of an id token without verifying it (display hint only). */
export function idTokenEmail(idToken: string): string | undefined {
  const parts = idToken.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { email?: unknown };
    return typeof payload.email === "string" ? payload.email : undefined;
  } catch {
    return undefined;
  }
}
