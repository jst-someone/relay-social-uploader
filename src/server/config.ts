import dotenv from "dotenv";

dotenv.config();

export interface AppConfig {
  appUrl: string;
  port: number;
  nodeEnv: string;
  isProduction: boolean;
  isHttps: boolean;
  databaseUrl: string;
  sessionSecret: string;
  tokenEncKey: string;
  cronSecret: string;
  adminEmail: string;
  adminPasswordHash: string;
  r2: {
    accountId: string;
    accessKeyId: string;
    secretAccessKey: string;
    bucket: string;
  };
  google: {
    clientId: string;
    clientSecret: string;
  };
  facebook: {
    appId: string;
    appSecret: string;
    graphVersion: string;
  };
  instagram: {
    appId: string;
    appSecret: string;
    graphVersion: string;
  };
  tiktok: {
    clientKey: string;
    clientSecret: string;
    directPostEnabled: boolean;
  };
  llm: {
    apiKey: string;
    model: string;
    baseUrl: string;
  };
  enableAnalyticsScopes: boolean;
  r2CleanupDays: number;
}

function cleanUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV || "development";
  const appUrl = cleanUrl(process.env.APP_URL || "http://localhost:3000");

  return {
    appUrl,
    port: Number(process.env.PORT || 3000),
    nodeEnv,
    isProduction: nodeEnv === "production",
    isHttps: appUrl.startsWith("https://"),
    databaseUrl: process.env.DATABASE_URL || "",
    sessionSecret: process.env.SESSION_SECRET || "",
    tokenEncKey: process.env.TOKEN_ENC_KEY || "",
    cronSecret: process.env.CRON_SECRET || "",
    adminEmail: (process.env.ADMIN_EMAIL || "").trim().toLowerCase(),
    adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || "",
    r2: {
      accountId: process.env.R2_ACCOUNT_ID || "",
      accessKeyId: process.env.R2_ACCESS_KEY_ID || "",
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || "",
      bucket: process.env.R2_BUCKET || ""
    },
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || ""
    },
    facebook: {
      appId: process.env.META_APP_ID || "",
      appSecret: process.env.META_APP_SECRET || "",
      graphVersion: process.env.META_GRAPH_VERSION || "v26.0"
    },
    instagram: {
      appId: process.env.INSTAGRAM_APP_ID || "",
      appSecret: process.env.INSTAGRAM_APP_SECRET || "",
      graphVersion: process.env.INSTAGRAM_GRAPH_VERSION || "v26.0"
    },
    tiktok: {
      clientKey: process.env.TIKTOK_CLIENT_KEY || "",
      clientSecret: process.env.TIKTOK_CLIENT_SECRET || "",
      directPostEnabled: process.env.ENABLE_TIKTOK_DIRECT_POST === "true"
    },
    llm: {
      apiKey: process.env.LLM_API_KEY || "",
      model: process.env.LLM_MODEL || "gpt-4o-mini",
      baseUrl: cleanUrl(process.env.LLM_BASE_URL || "")
    },
    enableAnalyticsScopes: process.env.ENABLE_ANALYTICS_SCOPES === "true",
    r2CleanupDays: Math.max(1, Number(process.env.R2_CLEANUP_DAYS || 7))
  };
}

export const config = loadConfig();

export function getRedirectUri(provider: "google" | "facebook" | "instagram" | "tiktok"): string {
  return `${config.appUrl}/api/oauth/${provider}/callback`;
}

export function isProviderConfigured(provider: "google" | "facebook" | "instagram" | "tiktok"): boolean {
  switch (provider) {
    case "google":
      return Boolean(config.google.clientId && config.google.clientSecret);
    case "facebook":
      return Boolean(config.facebook.appId && config.facebook.appSecret);
    case "instagram":
      return Boolean(config.instagram.appId && config.instagram.appSecret);
    case "tiktok":
      return Boolean(config.tiktok.clientKey && config.tiktok.clientSecret);
  }
}

export function isLlmConfigured(): boolean {
  return Boolean(config.llm.apiKey);
}

export function validateRequiredConfig(cfg: AppConfig): string[] {
  const missing: string[] = [];
  if (!cfg.databaseUrl) missing.push("DATABASE_URL");
  if (!cfg.tokenEncKey) missing.push("TOKEN_ENC_KEY");
  if (!cfg.sessionSecret) missing.push("SESSION_SECRET");
  if (!cfg.adminEmail) missing.push("ADMIN_EMAIL");
  if (!cfg.adminPasswordHash) missing.push("ADMIN_PASSWORD_HASH");
  return missing;
}
