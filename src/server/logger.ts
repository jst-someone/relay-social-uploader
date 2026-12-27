import { query } from "./db.js";

const SECRET_PATTERNS = [
  /ya29\.[A-Za-z0-9._-]+/g,
  /EA[A-Za-z0-9]{20,}/g,
  /IG[A-Za-z0-9._-]{25,}/g,
  /act\.[A-Za-z0-9._-]{20,}/g,
  /rft\.[A-Za-z0-9._-]{20,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi,
  /OAuth\s+[A-Za-z0-9._~+/-]+=*/gi,
  /(postgres(?:ql)?:\/\/[^:\s/]+:)([^@\s]+)(@)/gi,
  /(access_token|refresh_token|fb_exchange_token|client_secret|app_secret|api_key|key|authorization|x-cron-secret|cookie|b2_app_key|secret_access_key|code_verifier)=([^&\s]+)/gi
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, g1, g2, g3) => {
      if (g3 === "@" && g1 && g2) return `${g1}[REDACTED]${g3}`;
      if (g1 && match.includes("=")) return `${g1}=[REDACTED]`;
      return "[REDACTED]";
    });
  }
  return out;
}

export function sanitizeObject(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/token|secret|password|cookie|authorization|key/i.test(k)) {
      out[k] = "[REDACTED]";
    } else if (typeof v === "string") {
      out[k] = redactSecrets(v);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = sanitizeObject(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export async function recordLog(
  level: "info" | "warn" | "error",
  scope: string,
  message: string,
  meta: Record<string, unknown> = {}
): Promise<void> {
  const cleanMsg = redactSecrets(message).slice(0, 1500);
  const cleanMeta = sanitizeObject(meta);
  const prefix = `[${scope}]`;
  if (level === "error") console.error(prefix, cleanMsg);
  else if (level === "warn") console.warn(prefix, cleanMsg);
  else console.log(prefix, cleanMsg);

  try {
    await query(
      `INSERT INTO app_logs (level, scope, message, meta_json) VALUES ($1, $2, $3, $4::jsonb)`,
      [level, scope, cleanMsg, JSON.stringify(cleanMeta)]
    );
  } catch {
    // Never break application flow if logging fails
  }
}
