import { FastifyInstance } from "fastify";
import { Redis } from "ioredis";
import { prisma } from "../../db/client.js";
import { authMiddleware, requireAuth } from "../auth-middleware.js";
import { sendError } from "../errors.js";
import { assertUnlocked, assertVisible } from "../feature-flags.js";
import { loadConfig } from "../../config.js";
import { encryptToken } from "../../utils/encryption.js";
import { addJob } from "../../worker/queue.js";
import { requestKimiDeviceAuthorization } from "../../providers/kimi-oauth.js";
import { buildGeminiAuthUrl, parseGeminiRedirectUrl, exchangeGeminiCode, idTokenEmail } from "../../providers/gemini-oauth.js";

const config = loadConfig();
const STATE_TTL_SECONDS = 15 * 60;

// Short-lived storage for Gemini OAuth state (PKCE verifier + pending label).
let redis: Redis | null = null;
try {
  redis = new Redis(config.redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false });
  redis.on("error", () => { /* state store is best-effort */ });
} catch {
  redis = null;
}

async function storeGeminiState(state: string, value: { codeVerifier: string; label: string; userId: string }): Promise<void> {
  if (!redis) throw new Error("Redis unavailable");
  const tx = redis.multi();
  tx.set(`gemini-oauth:${state}`, JSON.stringify(value), "EX", STATE_TTL_SECONDS);
  tx.set(`gemini-oauth:user:${value.userId}`, state, "EX", STATE_TTL_SECONDS);
  await tx.exec();
}

function validateLabel(raw: unknown): string | null {
  const label = typeof raw === "string" ? raw.trim() : "";
  if (!label || label.length > 64) return null;
  return label;
}

export function providerOAuthRoutes(app: FastifyInstance) {
  /**
   * Kimi: start the device-code flow (same UX as the Codex connect).
   */
  app.post<{ Body: { label?: unknown } }>("/api/providers/oauth/kimi/connect", { preHandler: authMiddleware }, async (request, reply) => {
    if (!(await assertUnlocked("profiles", reply))) return;
    if (!(await assertVisible("profiles", reply))) return;
    const user = await requireAuth(request);
    const label = validateLabel(request.body?.label) ?? "Kimi account";

    const pendingJob = await prisma.connectionJob.findFirst({ where: { userId: user.id, provider: "kimi", status: "pending", expiresAt: { gt: new Date() } } });
    if (pendingJob) {
      return { jobId: pendingJob.id, verificationUrl: pendingJob.verificationUrl, userCode: pendingJob.userCode, expiresAt: pendingJob.expiresAt, status: "pending" };
    }

    try {
      const auth = await requestKimiDeviceAuthorization();
      const job = await prisma.connectionJob.create({
        data: { userId: user.id, provider: "kimi", deviceAuthId: auth.deviceCode, userCode: auth.userCode, verificationUrl: auth.verificationUrl, status: "pending", expiresAt: auth.expiresAt },
      });
      await addJob("provider-device-auth", config.redisUrl, { jobId: job.id, userId: user.id, provider: "kimi", deviceCode: auth.deviceCode, interval: auth.interval, label }, { jobId: job.id, attempts: 1 });
      return { jobId: job.id, verificationUrl: auth.verificationUrl, userCode: auth.userCode, expiresAt: auth.expiresAt, status: "pending" };
    } catch (error) {
      request.log.error({ error }, "Failed to start Kimi device flow");
      return sendError(reply, 502, error instanceof Error ? error.message : "Failed to reach Kimi auth", "upstream_error");
    }
  });

  /**
   * Kimi: poll the status of a device-flow job (the worker stores the credential on success).
   */
  app.get<{ Params: { jobId: string } }>("/api/providers/oauth/jobs/:jobId", { preHandler: authMiddleware }, async (request, reply) => {
    const user = await requireAuth(request);
    const job = await prisma.connectionJob.findFirst({ where: { id: request.params.jobId, userId: user.id, provider: "kimi" } });
    if (!job) return sendError(reply, 404, "Connection job not found", "not_found");
    return { status: job.status, expiresAt: job.expiresAt };
  });

  /**
   * Gemini: step 1 — build the consent URL. The user authorizes in the browser
   * and lands on a dead loopback page; they paste that URL back in step 2.
   */
  app.post<{ Body: { label?: unknown } }>("/api/providers/oauth/gemini/start", { preHandler: authMiddleware }, async (request, reply) => {
    if (!(await assertUnlocked("profiles", reply))) return;
    if (!(await assertVisible("profiles", reply))) return;
    const user = await requireAuth(request);
    const label = validateLabel(request.body?.label) ?? "Gemini account";
    const { state, codeVerifier, authUrl } = buildGeminiAuthUrl();
    try {
      await storeGeminiState(state, { codeVerifier, label, userId: user.id });
    } catch {
      return sendError(reply, 503, "State store unavailable, try again", "upstream_error");
    }
    return { authUrl, state };
  });

  /**
   * Gemini: step 2 — exchange the pasted redirect URL (or bare code) for tokens.
   */
  app.post<{ Body: { url?: unknown } }>("/api/providers/oauth/gemini/complete", { preHandler: authMiddleware }, async (request, reply) => {
    if (!(await assertUnlocked("profiles", reply))) return;
    if (!(await assertVisible("profiles", reply))) return;
    const user = await requireAuth(request);
    const rawUrl = typeof request.body?.url === "string" ? request.body.url : "";

    let code: string;
    let state: string | undefined;
    try {
      ({ code, state } = parseGeminiRedirectUrl(rawUrl));
    } catch (error) {
      return sendError(reply, 400, error instanceof Error ? error.message : "Invalid redirect URL", "validation", { url: error instanceof Error ? error.message : "Invalid redirect URL" });
    }

    // Resolve the pending flow: explicit state from the URL, or the user's
    // latest started flow when they pasted only the bare code.
    let pending: { codeVerifier: string; label: string; userId: string } | null = null;
    let stateKey = state ? `gemini-oauth:${state}` : null;
    try {
      if (!stateKey) {
        state = (await redis?.get(`gemini-oauth:user:${user.id}`)) ?? undefined;
        stateKey = state ? `gemini-oauth:${state}` : null;
      }
      const raw = stateKey ? await redis?.get(stateKey) : null;
      pending = raw ? JSON.parse(raw) as { codeVerifier: string; label: string; userId: string } : null;
      if (stateKey) await redis?.del(stateKey);
      if (state) await redis?.del(`gemini-oauth:user:${user.id}`);
    } catch { /* fall through */ }
    if (!pending || pending.userId !== user.id) return sendError(reply, 400, "This sign-in attempt expired or was already used. Start again.", "validation");

    try {
      const tokens = await exchangeGeminiCode(code, pending.codeVerifier);
      const email = tokens.email ?? (tokens.idToken ? idTokenEmail(tokens.idToken) : undefined);
      const duplicate = await prisma.providerCredential.findFirst({ where: { userId: user.id, provider: "gemini", label: { equals: pending.label, mode: "insensitive" }, revokedAt: null } });
      if (duplicate) return sendError(reply, 409, "A profile with this name already exists.", "conflict", { label: "A profile with this name already exists." });
      const credential = await prisma.providerCredential.create({
        data: {
          userId: user.id,
          provider: "gemini",
          label: pending.label,
          authType: "oauth",
          status: "active",
          apiKey: encryptToken(tokens.accessToken, config.tokenEncryptionKey),
          refreshToken: encryptToken(tokens.refreshToken, config.tokenEncryptionKey),
          ...(tokens.idToken ? { idToken: encryptToken(tokens.idToken, config.tokenEncryptionKey) } : {}),
          expiresAt: tokens.expiresAt,
          accountEmail: email ?? null,
        },
      });
      return reply.status(201).send({ id: credential.id, provider: credential.provider, label: credential.label, status: credential.status, account_email: credential.accountEmail });
    } catch (error) {
      request.log.error({ error }, "Gemini token exchange failed");
      return sendError(reply, 502, error instanceof Error ? error.message : "Gemini token exchange failed", "upstream_error");
    }
  });
}
