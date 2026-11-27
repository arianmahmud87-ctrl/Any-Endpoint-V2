export interface AppConfig {
  databaseUrl: string;
  redisUrl: string;
  upstreamBaseUrl?: string;
  authSecret: string;
  googleClientId?: string;
  googleClientSecret?: string;
  tokenEncryptionKey: string;
  apiKeyHashSecret: string;
  domain: string;
  cookieDomain?: string;
  cookieSecure: boolean;
  availableModels?: string[];
  adminEmail?: string;
  localAuthEmail?: string;
  localAuthPassword?: string;
  kimiBaseUrl: string;
  kimiOauthBaseUrl: string;
  geminiBaseUrl: string;
  geminiCodeAssistUrl: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseUrl = env.DATABASE_URL;
  const redisUrl = env.REDIS_URL;
  const authSecret = env.AUTH_SECRET;
  const googleClientId = env.GOOGLE_CLIENT_ID;
  const googleClientSecret = env.GOOGLE_CLIENT_SECRET;
  const tokenEncryptionKey = env.TOKEN_ENCRYPTION_KEY;
  const apiKeyHashSecret = env.API_KEY_HASH_SECRET;
  const domain = env.DOMAIN;

  const adminEmail = env.ADMIN_EMAIL?.trim().toLowerCase() || undefined;
  if (adminEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
    throw new Error("ADMIN_EMAIL must be a valid email address");
  }

  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!redisUrl) throw new Error("REDIS_URL is required");
  if (!authSecret) throw new Error("AUTH_SECRET is required");
  if (!tokenEncryptionKey) throw new Error("TOKEN_ENCRYPTION_KEY is required");
  if (!apiKeyHashSecret) throw new Error("API_KEY_HASH_SECRET is required");
  if (!domain) throw new Error("DOMAIN is required");

  // Google OAuth is optional; when absent, local password login (LOCAL_AUTH_*) is used.
  if ((googleClientId && !googleClientSecret) || (!googleClientId && googleClientSecret)) {
    throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must both be set or both be empty");
  }
  const localAuthEmail = env.LOCAL_AUTH_EMAIL?.trim().toLowerCase() || undefined;
  const localAuthPassword = env.LOCAL_AUTH_PASSWORD || undefined;
  if (localAuthPassword && localAuthPassword.length < 12) {
    throw new Error("LOCAL_AUTH_PASSWORD must be at least 12 characters");
  }

  if (!/^https?:\/\//.test(domain)) throw new Error("DOMAIN must start with http:// or https://");
  if (!/^[0-9a-fA-F]{64}$/.test(tokenEncryptionKey)) {
    throw new Error("TOKEN_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)");
  }

  // Validate hash secret length
  if (apiKeyHashSecret.length < 32) {
    throw new Error("API_KEY_HASH_SECRET must be at least 32 characters");
  }

  const cookieDomain = new URL(domain).hostname;
  return {
    databaseUrl,
    redisUrl,
    upstreamBaseUrl: env.UPSTREAM_BASE_URL || undefined,
    authSecret,
    googleClientId,
    googleClientSecret,
    tokenEncryptionKey,
    apiKeyHashSecret,
    domain,
    // Browsers reject a Domain attribute set to a bare IP — omit it for IP hosts.
    cookieDomain: /^\d{1,3}(\.\d{1,3}){3}$/.test(cookieDomain) ? undefined : cookieDomain,
    cookieSecure: domain.startsWith("https://"),
    availableModels: env.AVAILABLE_MODELS?.split(",").map((s) => s.trim()).filter(Boolean),
    adminEmail,
    localAuthEmail,
    localAuthPassword,
    kimiBaseUrl: (env.KIMI_BASE_URL || "https://api.moonshot.ai/v1").replace(/\/$/, ""),
    kimiOauthBaseUrl: (env.KIMI_OAUTH_BASE_URL || "https://api.kimi.com/coding/v1").replace(/\/$/, ""),
    geminiBaseUrl: (env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta/openai").replace(/\/$/, ""),
    geminiCodeAssistUrl: (env.GEMINI_CODE_ASSIST_URL || "https://daily-cloudcode-pa.googleapis.com").replace(/\/$/, ""),
  };
}
