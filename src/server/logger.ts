import { query } from "./db.js";

const SECRET_PATTERNS = [
  /ya29\.[A-Za-z0-9._-]+/g,
  /EA[A-Za-z0-9]{20,}/g,
  /IG[A-Za-z0-9._-]{25,}/g,
  /act\.[A-Za-z0-9._-]{20,}/g,
  /rft\.[A-Za-z0-9._-]{20,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /sk-[A-Za-z0-9_-]{20,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._~+/|-]+=*/gi,
  /OAuth\s+[A-Za-z0-9._~+/|-]+=*/gi,
  /(postgres(?:ql)?:\/\/[^:\s/]+:)([^@\s]+)(@)/gi,
  /\b(access_token|refresh_token|input_token|fb_exchange_token|client_secret|app_secret|api_key|apiKey|accessToken|refreshToken|inputToken|clientSecret|appSecret|b2AppKey|secretAccessKey|private_?key|session[-_]?id|password|secret|code|key|authorization|x-cron-secret|cookie|b2_app_key|secret_access_key|code_verifier|X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token)=([^&\s]+)/gi,
  /(['"])(access_token|refresh_token|input_token|fb_exchange_token|client_secret|app_secret|api_key|apiKey|accessToken|refreshToken|inputToken|clientSecret|appSecret|private_?key|session[-_]?id|authorization|cookie|password|secret)\1\s*:\s*(['"])((?:\\.|[^'"\\])+)\3/gi,
  /\b(authorization|x-cron-secret|cookie|password|secret|private_?key|session[-_]?id|input_token|inputToken|api_key|apiKey|client_secret|clientSecret|access_token|accessToken|refresh_token|refreshToken)\s*:\s*([^\s,}"']+)/gi
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, g1, g2, g3) => {
      if (g3 === "@" && g1 && g2) return `${g1}[REDACTED]${g3}`;
      if ((match.startsWith('"') || match.startsWith("'")) && g1 && g2 && g3) {
        return `${g1}${g2}${g1}:${g3}[REDACTED]${g3}`;
      }
      if (g1 && match.includes("=")) return `${g1}=[REDACTED]`;
      if (g1 && match.includes(":")) return `${g1}: [REDACTED]`;
      return "[REDACTED]";
    });
  }
  return out;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[TRUNCATED]";
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeValue(item, depth + 1));
  if (value && typeof value === "object") {
    return sanitizeObject(value as Record<string, unknown>, depth + 1);
  }
  return value;
}

export function sanitizeObject(obj: Record<string, unknown>, depth = 0): Record<string, unknown> {
  if (depth > 5) return { _: "[TRUNCATED]" };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/token|secret|password|cookie|authorization|private_?key|session_?id|api_?key|app_?key|access_?key/i.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = sanitizeValue(v, depth);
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
