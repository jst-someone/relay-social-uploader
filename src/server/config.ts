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
  b2: {
    endpoint: string;
    region: string;
    keyId: string;
    appKey: string;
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
    configId: string;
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
  smtp: {
    host: string;
    port: number;
    secure: boolean;
    user: string;
    pass: string;
    to: string;
    from: string;
  };
  gmailWebhook: {
    url: string;
    secret: string;
  };
  enableAnalyticsScopes: boolean;
  r2CleanupDays: number;
}

function cleanUrl(raw: string): string {
  return raw.replace(/\/+$/, "");
}

export function normalizeB2Endpoint(raw: string): string {
  const trimmed = cleanUrl(raw.trim());
  if (!trimmed) return "";
  if (/^https:\/\//i.test(trimmed)) return trimmed;
  if (/^http:\/\//i.test(trimmed)) return trimmed.replace(/^http:\/\//i, "https://");
  return `https://${trimmed}`;
}

export function deriveB2Region(endpoint: string, explicitRegion: string): string {
  const region = explicitRegion.trim();
  if (region) return region;
  const match = endpoint.match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/i);
  return match ? match[1].toLowerCase() : "";
}

export function isB2EndpointRegionConsistent(endpoint: string, region: string): boolean {
  if (!endpoint || !region) return false;
  const match = endpoint.match(/s3\.([a-z0-9-]+)\.backblazeb2\.com/i);
  if (!match) return true; // Non-standard custom S3-compatible endpoint
  return match[1].toLowerCase() === region.trim().toLowerCase();
}

export function parseCleanupDays(raw: string | undefined, fallback = 7): number {
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(365, Math.floor(parsed));
}

export function parseSmtpPort(raw: string | undefined, fallback = 465): number {
  const parsed = Number(raw?.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) return fallback;
  return parsed;
}

export function parseSmtpSecure(raw: string | undefined, port: number): boolean {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return port === 465;
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV || "development";
  const appUrl = cleanUrl(process.env.APP_URL || "http://localhost:3000");
  const b2Endpoint = normalizeB2Endpoint(process.env.B2_ENDPOINT || "");
  const b2Region = deriveB2Region(b2Endpoint, process.env.B2_REGION || "");
  const metaGraphVersion = process.env.META_GRAPH_VERSION || "v26.0";
  const smtpPort = parseSmtpPort(process.env.SMTP_PORT, 465);
  const smtpSecure = parseSmtpSecure(process.env.SMTP_SECURE, smtpPort);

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
    b2: {
      endpoint: b2Endpoint,
      region: b2Region,
      keyId: (process.env.B2_KEY_ID || "").trim(),
      appKey: (process.env.B2_APP_KEY || "").trim(),
      bucket: (process.env.B2_BUCKET || "").trim()
    },
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID || "",
      clientSecret: process.env.GOOGLE_CLIENT_SECRET || ""
    },
    facebook: {
      appId: process.env.META_APP_ID || "",
      appSecret: process.env.META_APP_SECRET || "",
      graphVersion: metaGraphVersion
    },
    instagram: {
      // Instagram API with Unified Login (Facebook Login for Business + config_id)
      // Uses META_APP_ID / META_APP_SECRET and graph.facebook.com/{META_GRAPH_VERSION}
      configId: (process.env.INSTAGRAM_CONFIG_ID || "").trim(),
      graphVersion: metaGraphVersion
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
    smtp: {
      host: (process.env.SMTP_HOST || "").trim() || "smtp.gmail.com",
      port: smtpPort,
      secure: smtpSecure,
      user: (process.env.SMTP_USER || "").trim(),
      pass: process.env.SMTP_PASS || "",
      to: (process.env.NOTIFY_EMAIL_TO || "").trim(),
      from: (process.env.NOTIFY_EMAIL_FROM || "").trim()
    },
    gmailWebhook: {
      url: (process.env.GMAIL_WEBHOOK_URL || "").trim(),
      secret: process.env.GMAIL_WEBHOOK_SECRET || ""
    },
    enableAnalyticsScopes: process.env.ENABLE_ANALYTICS_SCOPES === "true",
    r2CleanupDays: parseCleanupDays(process.env.B2_CLEANUP_DAYS || process.env.R2_CLEANUP_DAYS, 7)
  };
}

export const config = loadConfig();

export function getMissingSmtpEnvVars(smtp = config.smtp): string[] {
  const missing: string[] = [];
  if (!smtp.user.trim()) missing.push("SMTP_USER");
  if (!smtp.pass) missing.push("SMTP_PASS");
  if (!smtp.to.trim()) missing.push("NOTIFY_EMAIL_TO");
  return missing;
}

export function isSmtpConfigured(smtp = config.smtp): boolean {
  return getMissingSmtpEnvVars(smtp).length === 0;
}

export function getEmailDeliveryState(
  smtp = config.smtp,
  gmailWebhook = config.gmailWebhook
): { mode: "webhook" | "smtp" | null; missing: string[] } {
  const webhookUrl = gmailWebhook.url.trim();
  const webhookSecret = gmailWebhook.secret;
  if (webhookUrl || webhookSecret) {
    const missing: string[] = [];
    if (!webhookUrl) missing.push("GMAIL_WEBHOOK_URL");
    if (!webhookSecret) missing.push("GMAIL_WEBHOOK_SECRET");
    return { mode: "webhook", missing };
  }
  const hasAnySmtp = Boolean(smtp.user.trim() || smtp.pass || smtp.to.trim());
  if (hasAnySmtp) {
    return { mode: "smtp", missing: getMissingSmtpEnvVars(smtp) };
  }
  return { mode: null, missing: ["GMAIL_WEBHOOK_URL", "GMAIL_WEBHOOK_SECRET"] };
}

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
      return Boolean(
        config.facebook.appId && config.facebook.appSecret && config.instagram.configId
      );
    case "tiktok":
      return Boolean(config.tiktok.clientKey && config.tiktok.clientSecret);
  }
}

export function isLlmConfigured(): boolean {
  return Boolean(config.llm.apiKey);
}

function isPlaceholder(val: string): boolean {
  const lower = val.trim().toLowerCase();
  return (
    lower.startsWith("replace-with-") ||
    lower.startsWith("your-") ||
    lower.startsWith("changeme") ||
    lower.startsWith("change-me") ||
    lower.startsWith("todo") ||
    lower === "example" ||
    lower === "placeholder" ||
    lower.includes("user:password@host") ||
    lower.includes("example.com") ||
    lower.endsWith("$...")
  );
}

export function isValidAppUrl(raw: string, requireHttps = false): boolean {
  try {
    const parsed = new URL(raw);
    if (requireHttps) {
      if (parsed.protocol !== "https:") return false;
      if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") return false;
    } else if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (parsed.pathname && parsed.pathname !== "/") return false;
    return true;
  } catch {
    return false;
  }
}

export function validateRequiredConfig(cfg: AppConfig): string[] {
  const missing: string[] = [];
  if (!cfg.databaseUrl || (cfg.isProduction && isPlaceholder(cfg.databaseUrl))) missing.push("DATABASE_URL");
  if (
    !cfg.tokenEncKey ||
    (cfg.isProduction && (isPlaceholder(cfg.tokenEncKey) || cfg.tokenEncKey.trim().length < 32))
  ) {
    missing.push("TOKEN_ENC_KEY");
  }
  if (
    !cfg.sessionSecret ||
    (cfg.isProduction && (isPlaceholder(cfg.sessionSecret) || cfg.sessionSecret.trim().length < 16))
  ) {
    missing.push("SESSION_SECRET");
  }
  if (!cfg.adminEmail || (cfg.isProduction && isPlaceholder(cfg.adminEmail))) missing.push("ADMIN_EMAIL");
  if (
    !cfg.adminPasswordHash ||
    (cfg.isProduction &&
      (isPlaceholder(cfg.adminPasswordHash) || !/^\$argon2(id|i|d)\$v=\d+\$/.test(cfg.adminPasswordHash)))
  ) {
    missing.push("ADMIN_PASSWORD_HASH");
  }
  if (cfg.isProduction && cfg.cronSecret && isPlaceholder(cfg.cronSecret)) missing.push("CRON_SECRET");
  if (cfg.isProduction && cfg.b2?.keyId && isPlaceholder(cfg.b2.keyId)) missing.push("B2_KEY_ID");
  if (cfg.isProduction && cfg.b2?.appKey && isPlaceholder(cfg.b2.appKey)) missing.push("B2_APP_KEY");
  if (cfg.isProduction && cfg.google?.clientSecret && isPlaceholder(cfg.google.clientSecret)) {
    missing.push("GOOGLE_CLIENT_SECRET");
  }
  if (cfg.isProduction && cfg.facebook?.appSecret && isPlaceholder(cfg.facebook.appSecret)) {
    missing.push("META_APP_SECRET");
  }
  if (cfg.isProduction && cfg.instagram?.configId && isPlaceholder(cfg.instagram.configId)) {
    missing.push("INSTAGRAM_CONFIG_ID");
  }
  if (cfg.isProduction && cfg.tiktok?.clientSecret && isPlaceholder(cfg.tiktok.clientSecret)) {
    missing.push("TIKTOK_CLIENT_SECRET");
  }
  if (cfg.isProduction && cfg.appUrl) {
    const requireHttps = process.env.ALLOW_INSECURE_APP_URL !== "true";
    if (!isValidAppUrl(cfg.appUrl, requireHttps)) missing.push("APP_URL");
  }
  return missing;
}
