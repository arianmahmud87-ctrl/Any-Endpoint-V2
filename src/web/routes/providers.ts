import { FastifyInstance } from "fastify";
import { prisma } from "../../db/client.js";
import { encryptToken } from "../../utils/encryption.js";
import { authMiddleware, requireAuth } from "../auth-middleware.js";
import { sendError } from "../errors.js";
import { assertUnlocked, assertVisible } from "../feature-flags.js";
import { loadConfig } from "../../config.js";
import { isProviderId, PROVIDERS } from "../../providers/registry.js";
import { fetchGeminiQuota } from "../../providers/gemini-quota.js";

const config = loadConfig();
type AddBody = { provider?: unknown; label?: unknown; apiKey?: unknown };

function safeCredential(c: { id: string; provider: string; label: string; status: string; authType: string; accountEmail: string | null; expiresAt: Date | null; lastUsedAt: Date | null; createdAt: Date }) {
  return { id: c.id, provider: c.provider, label: c.label, status: c.status, auth_type: c.authType, account_email: c.accountEmail, expires_at: c.expiresAt?.toISOString() ?? null, last_used_at: c.lastUsedAt?.toISOString() ?? null, created_at: c.createdAt.toISOString() };
}

export function providerRoutes(app: FastifyInstance) {
  app.post<{ Body: AddBody }>("/api/providers/credentials", { preHandler: authMiddleware }, async (request, reply) => {
    if (!(await assertUnlocked("profiles", reply))) return;
    if (!(await assertVisible("profiles", reply))) return;
    const user = await requireAuth(request);
    const body = request.body ?? {};
    const fields: Record<string, string> = {};
    const provider = isProviderId(body.provider) ? body.provider : null;
    if (!provider) fields.provider = "Choose a provider.";
    const label = typeof body.label === "string" ? body.label.trim() : "";
    if (!label) fields.label = "Profile name is required.";
    else if (label.length > 64) fields.label = "Use 64 characters or fewer.";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
    if (!apiKey) fields.apiKey = "API key is required.";
    else if (apiKey.length < 20 || apiKey.length > 512) fields.apiKey = "API key looks too short or too long.";
    else if (provider && !apiKey.startsWith(PROVIDERS[provider].keyPrefix)) fields.apiKey = `This doesn't look like a ${PROVIDERS[provider].label} API key (expected to start with "${PROVIDERS[provider].keyPrefix}").`;
    if (Object.keys(fields).length) return sendError(reply, 400, "Check the highlighted fields.", "validation", fields);

    const duplicate = await prisma.providerCredential.findFirst({ where: { userId: user.id, provider: provider!, label: { equals: label, mode: "insensitive" }, revokedAt: null } });
    if (duplicate) return sendError(reply, 409, "A profile with this name already exists.", "conflict", { label: "A profile with this name already exists." });
    const credential = await prisma.providerCredential.create({
      data: { userId: user.id, provider: provider!, label, status: "active", apiKey: encryptToken(apiKey, config.tokenEncryptionKey) },
    });
    return reply.status(201).send(safeCredential(credential));
  });

  app.get("/api/providers/credentials", { preHandler: authMiddleware }, async (request) => {
    const user = await requireAuth(request);
    const rows = await prisma.providerCredential.findMany({ where: { userId: user.id, revokedAt: null }, orderBy: { createdAt: "asc" } });
    return rows.map(safeCredential);
  });

  // Live Antigravity quota for the user's Gemini OAuth accounts.
  app.get("/api/providers/gemini/quota", { preHandler: authMiddleware }, async (request) => {
    const user = await requireAuth(request);
    const rows = await prisma.providerCredential.findMany({ where: { userId: user.id, provider: "gemini", authType: "oauth", revokedAt: null, status: "active" } });
    const accounts = [];
    for (const row of rows) {
      try {
        const quota = await fetchGeminiQuota(row, config.tokenEncryptionKey, config.geminiCodeAssistUrl);
        accounts.push({
          credential: { id: row.id, label: row.label, account_email: row.accountEmail },
          plan: quota.planLabel,
          models: quota.models.map((m) => ({ id: m.id, display_name: m.displayName, remaining: m.remainingFraction, reset_time: m.resetTime })),
        });
      } catch (error) {
        accounts.push({ credential: { id: row.id, label: row.label, account_email: row.accountEmail }, error: error instanceof Error ? error.message : "quota fetch failed", models: [] });
      }
    }
    return { accounts, fetched_at: new Date().toISOString() };
  });

  app.post<{ Params: { credentialId: string; action: "enable" | "disable" } }>("/api/providers/credentials/:credentialId/:action", { preHandler: authMiddleware }, async (request, reply) => {
    const user = await requireAuth(request);
    if (request.params.action !== "enable" && request.params.action !== "disable") return sendError(reply, 404, "Resource unavailable.", "not_found");
    const row = await prisma.providerCredential.findFirst({ where: { id: request.params.credentialId, userId: user.id, revokedAt: null } });
    if (!row) return sendError(reply, 404, "Credential not found", "not_found");
    const updated = await prisma.providerCredential.update({ where: { id: row.id }, data: { status: request.params.action === "disable" ? "disabled" : "active" } });
    return safeCredential(updated);
  });

  app.delete<{ Params: { credentialId: string } }>("/api/providers/credentials/:credentialId", { preHandler: authMiddleware }, async (request, reply) => {
    if (!(await assertUnlocked("profiles", reply))) return;
    if (!(await assertVisible("profiles", reply))) return;
    const user = await requireAuth(request);
    const result = await prisma.providerCredential.updateMany({ where: { id: request.params.credentialId, userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), status: "revoked" } });
    if (result.count === 0) return sendError(reply, 404, "Credential not found", "not_found");
    return { success: true };
  });
}
