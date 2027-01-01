import { createHash } from "node:crypto";
import nodemailer from "nodemailer";
import { config, getMissingSmtpEnvVars, type AppConfig } from "./config.js";
import { query } from "./db.js";
import { redactSecrets, recordLog } from "./logger.js";
import type {
  EmailNotificationFilters,
  EmailStatusDTO,
  NotificationDTO
} from "../shared/types.js";

export const DEFAULT_EMAIL_NOTIFICATION_FILTERS: EmailNotificationFilters = {
  failed: true,
  reconnect: true,
  automation: true,
  published: true,
  info: false
};

export const SMTP_TIMEOUT_MS = 10_000;
export const EMAIL_RETRY_DELAY_MS = 1_000;
export const EMAIL_DEDUPE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const EMAIL_DEDUPE_MAX_ENTRIES = 500;
const EMAIL_STATUS_KEY = "email_status";

export type MailCategory = keyof EmailNotificationFilters;

export interface EmailMessage {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface MailTransport {
  sendMail(message: EmailMessage): Promise<unknown>;
}

export interface ForwardNotificationInput {
  kind: NotificationDTO["kind"];
  title: string;
  message: string;
  videoId?: string | null;
}

interface PersistedEmailStatus {
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

interface DedupeEntry {
  firstSentAt: number;
  suppressedCount: number;
}

/**
 * In-memory dedupe/rate-limit window per (kind, title).
 *
 * Behavior:
 * - The first alert for a given (kind, title) inside a 5-minute window sends immediately.
 * - Repeated identical alerts arriving within that 5-minute window are suppressed from
 *   sending additional emails, incrementing `suppressedCount`.
 * - Once 5 minutes have passed, the next alert sends and notes how many duplicates were
 *   collapsed in the previous window (and starts a fresh window).
 * - Entries are pruned when expired / over EMAIL_DEDUPE_MAX_ENTRIES so memory stays bounded.
 */
const dedupeMap = new Map<string, DedupeEntry>();

let cachedTransport: MailTransport | null = null;
let cachedTransportKey: string | null = null;
let memoryStatus: PersistedEmailStatus = {
  lastSentAt: null,
  lastError: null,
  lastErrorAt: null
};

export function mapKindToEmailCategory(kind: NotificationDTO["kind"]): MailCategory {
  switch (kind) {
    case "failure":
    case "needs_check":
      return "failed";
    case "reconnect":
      return "reconnect";
    case "automation":
      return "automation";
    case "success":
    case "tiktok_draft":
      return "published";
    case "info":
    default:
      return "info";
  }
}

export function normalizeEmailFilters(raw: unknown): EmailNotificationFilters {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_EMAIL_NOTIFICATION_FILTERS };
  }
  const obj = raw as Record<string, unknown>;
  return {
    failed: typeof obj.failed === "boolean" ? obj.failed : DEFAULT_EMAIL_NOTIFICATION_FILTERS.failed,
    reconnect:
      typeof obj.reconnect === "boolean" ? obj.reconnect : DEFAULT_EMAIL_NOTIFICATION_FILTERS.reconnect,
    automation:
      typeof obj.automation === "boolean" ? obj.automation : DEFAULT_EMAIL_NOTIFICATION_FILTERS.automation,
    published:
      typeof obj.published === "boolean" ? obj.published : DEFAULT_EMAIL_NOTIFICATION_FILTERS.published,
    info: typeof obj.info === "boolean" ? obj.info : DEFAULT_EMAIL_NOTIFICATION_FILTERS.info
  };
}

export function maskEmailAddress(email: string): string | null {
  const trimmed = email.trim();
  const at = trimmed.indexOf("@");
  if (at <= 0 || at === trimmed.length - 1) return null;
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (local.length <= 2) {
    return `${local[0]}***@${domain}`;
  }
  return `${local[0]}***${local[local.length - 1]}@${domain}`;
}

export function stripSensitiveContent(input: string, smtp?: AppConfig["smtp"]): string {
  let out = input;
  // Strip signed media URLs / URLs carrying query auth parameters
  out = out.replace(
    /https?:\/\/[^\s"'<>]*?(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|Signature=|access_token=|refresh_token=|client_secret=|x-cron-secret=)[^\s"'<>]*/gi,
    "[REDACTED_URL]"
  );
  out = redactSecrets(out);
  if (config.cronSecret && config.cronSecret.length >= 4) {
    out = out.split(config.cronSecret).join("[REDACTED]");
  }
  const pass = smtp?.pass ?? config.smtp.pass;
  if (pass && pass.length >= 2) {
    out = out.split(pass).join("[REDACTED]");
  }
  return out;
}

export function isSmtpAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const obj = err as { responseCode?: unknown; code?: unknown; message?: unknown; response?: unknown };
  if (obj.responseCode === 535) return true;
  if (typeof obj.code === "string" && obj.code.toUpperCase() === "EAUTH") return true;
  const combined = `${String(obj.message ?? "")} ${String(obj.response ?? "")}`;
  return /\b535\b|invalid login|username and password not accepted|badcredentials/i.test(combined);
}

export function sanitizeSmtpError(err: unknown, smtp?: AppConfig["smtp"]): string {
  if (isSmtpAuthError(err)) {
    return "SMTP authentication failed (535) — check SMTP_USER/SMTP_PASS (App Password)";
  }
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown SMTP error");
  let clean = stripSensitiveContent(raw, smtp);
  const user = smtp?.user ?? config.smtp.user;
  const to = smtp?.to ?? config.smtp.to;
  const from = smtp?.from ?? config.smtp.from;
  for (const val of [user, to, from]) {
    if (val && val.length >= 4) {
      clean = clean.split(val).join("[REDACTED_EMAIL]");
    }
  }
  clean = clean.replace(/\s+/g, " ").trim();
  return (clean || "Unknown SMTP error").slice(0, 240);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatKolkataTimestamp(date: Date): string {
  try {
    const formatted = new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: true
    }).format(date);
    return `${formatted} IST`;
  } catch {
    return `${date.toISOString()} UTC`;
  }
}

export function formatFromHeader(smtp: AppConfig["smtp"]): string {
  const raw = (smtp.from || smtp.user).trim().replace(/[\r\n]+/g, " ");
  const angleMatch = raw.match(/<([^<>]+)>/);
  const fromAddr = (angleMatch ? angleMatch[1] : raw).trim().replace(/[\r\n<>"]/g, "");
  return `Relay Studio <${fromAddr}>`;
}

function sanitizeHeaderLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
}

export function buildNotificationEmail(
  input: ForwardNotificationInput,
  opts: {
    appUrl: string;
    smtp: AppConfig["smtp"];
    now?: Date;
    collapsedCount?: number;
  }
): EmailMessage {
  const now = opts.now ?? new Date();
  const isFailure = input.kind === "failure" || input.kind === "needs_check";
  const cleanTitle = sanitizeHeaderLine(stripSensitiveContent(input.title, opts.smtp)).slice(0, 140);
  const subjectPrefix = isFailure && !/^FAILED\s*:/i.test(cleanTitle) ? "FAILED: " : "";
  const subject = `[Relay Studio] ${subjectPrefix}${cleanTitle}`;

  const cleanMessage = stripSensitiveContent(input.message, opts.smtp).slice(0, 1200);
  const timestamp = formatKolkataTimestamp(now);
  const baseUrl = opts.appUrl.replace(/\/+$/, "");
  const historyUrl = `${baseUrl}/history`;
  const kindLabel = input.kind.replace(/_/g, " ");
  const collapsedNote =
    opts.collapsedCount && opts.collapsedCount > 0
      ? `Note: ${opts.collapsedCount} repeated alert${opts.collapsedCount === 1 ? " was" : "s were"} collapsed in the previous 5-minute window.`
      : null;

  const lines: string[] = [
    cleanMessage,
    "",
    `Type: ${kindLabel}`,
    `Time (Asia/Kolkata): ${timestamp}`
  ];
  if (input.videoId) {
    lines.push(`Video ID: ${stripSensitiveContent(input.videoId, opts.smtp)}`);
  }
  if (collapsedNote) {
    lines.push("", collapsedNote);
  }
  lines.push("", `View History: ${historyUrl}`);

  const htmlParts = [
    `<div style="font-family:Inter,Arial,sans-serif;color:#18181b;line-height:1.5;max-width:560px">`,
    `<h2 style="margin:0 0 8px;font-size:16px;color:${isFailure ? "#be123c" : "#18181b"}">${escapeHtml(subjectPrefix + cleanTitle)}</h2>`,
    `<p style="margin:0 0 14px;font-size:14px;white-space:pre-line">${escapeHtml(cleanMessage)}</p>`,
    `<table style="font-size:12px;color:#52525b;border-collapse:collapse;margin-bottom:14px">`,
    `<tr><td style="padding:2px 12px 2px 0;font-weight:600">Type</td><td style="padding:2px 0">${escapeHtml(kindLabel)}</td></tr>`,
    `<tr><td style="padding:2px 12px 2px 0;font-weight:600">Time</td><td style="padding:2px 0">${escapeHtml(timestamp)}</td></tr>`,
    ...(input.videoId
      ? [
          `<tr><td style="padding:2px 12px 2px 0;font-weight:600">Video ID</td><td style="padding:2px 0;font-family:monospace">${escapeHtml(stripSensitiveContent(input.videoId, opts.smtp))}</td></tr>`
        ]
      : []),
    `</table>`,
    ...(collapsedNote
      ? [`<p style="margin:0 0 14px;font-size:12px;color:#92400e;background:#fef3c7;padding:8px 10px;border-radius:6px">${escapeHtml(collapsedNote)}</p>`]
      : []),
    `<p style="margin:0"><a href="${escapeHtml(historyUrl)}" style="display:inline-block;padding:8px 14px;background:#18181b;color:#ffffff;text-decoration:none;border-radius:6px;font-size:13px">Open Relay Studio History</a></p>`,
    `</div>`
  ];

  return {
    from: formatFromHeader(opts.smtp),
    to: opts.smtp.to,
    subject,
    text: lines.join("\n"),
    html: htmlParts.join("")
  };
}

function getOrCreateTransporter(smtp: AppConfig["smtp"]): MailTransport {
  const passDigest = createHash("sha256").update(smtp.pass).digest("hex");
  const key = JSON.stringify({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    user: smtp.user,
    from: smtp.from,
    to: smtp.to,
    passDigest
  });
  // Rebuild if config changed (including credential rotation without keeping raw pass in key)
  if (cachedTransport && cachedTransportKey === key) {
    return cachedTransport;
  }
  const transporter = nodemailer.createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure,
    auth: {
      user: smtp.user,
      pass: smtp.pass
    },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS
  });
  cachedTransport = transporter;
  cachedTransportKey = key;
  return transporter;
}

function pruneDedupeMap(nowMs: number): void {
  for (const [k, entry] of dedupeMap) {
    if (nowMs - entry.firstSentAt >= EMAIL_DEDUPE_WINDOW_MS) {
      // Keep expired entries with suppressedCount > 0 only until map grows too large
      if (dedupeMap.size > EMAIL_DEDUPE_MAX_ENTRIES || nowMs - entry.firstSentAt >= EMAIL_DEDUPE_WINDOW_MS * 6) {
        dedupeMap.delete(k);
      }
    }
  }
  if (dedupeMap.size > EMAIL_DEDUPE_MAX_ENTRIES) {
    const oldest = Array.from(dedupeMap.entries()).sort((a, b) => a[1].firstSentAt - b[1].firstSentAt);
    const removeCount = dedupeMap.size - EMAIL_DEDUPE_MAX_ENTRIES;
    for (let i = 0; i < removeCount; i++) {
      dedupeMap.delete(oldest[i][0]);
    }
  }
}

export function checkEmailDedupe(
  kind: NotificationDTO["kind"],
  title: string,
  nowMs = Date.now()
): { send: boolean; collapsedCount: number } {
  pruneDedupeMap(nowMs);
  const key = `${kind}:${title.trim().toLowerCase().slice(0, 160)}`;
  const existing = dedupeMap.get(key);
  if (!existing) {
    dedupeMap.set(key, { firstSentAt: nowMs, suppressedCount: 0 });
    return { send: true, collapsedCount: 0 };
  }
  if (nowMs - existing.firstSentAt < EMAIL_DEDUPE_WINDOW_MS) {
    existing.suppressedCount += 1;
    return { send: false, collapsedCount: existing.suppressedCount };
  }
  const collapsedCount = existing.suppressedCount;
  dedupeMap.set(key, { firstSentAt: nowMs, suppressedCount: 0 });
  return { send: true, collapsedCount };
}

export function resetEmailDedupeForTests(): void {
  dedupeMap.clear();
  cachedTransport = null;
  cachedTransportKey = null;
  memoryStatus = { lastSentAt: null, lastError: null, lastErrorAt: null };
}

async function sendWithTimeout(transport: MailTransport, message: EmailMessage, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      transport.sendMail(message),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`SMTP send timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function persistEmailStatus(patch: Partial<PersistedEmailStatus>, persist = true): Promise<void> {
  memoryStatus = { ...memoryStatus, ...patch };
  if (!persist) return;
  try {
    await query(
      `INSERT INTO app_settings (key, value_json, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET
         value_json = COALESCE(app_settings.value_json, '{}'::jsonb) || EXCLUDED.value_json,
         updated_at = NOW()`,
      [EMAIL_STATUS_KEY, JSON.stringify(patch)]
    );
  } catch {
    // Non-fatal: keep in-memory status
  }
}

export async function getEmailStatus(smtp = config.smtp): Promise<EmailStatusDTO> {
  const missing = getMissingSmtpEnvVars(smtp);
  let status = memoryStatus;
  if (!status.lastSentAt && !status.lastErrorAt) {
    try {
      const r = await query<{ value_json: Partial<PersistedEmailStatus> | null }>(
        `SELECT value_json FROM app_settings WHERE key = $1`,
        [EMAIL_STATUS_KEY]
      );
      const row = r.rows[0]?.value_json;
      if (row) {
        status = {
          lastSentAt: typeof row.lastSentAt === "string" ? row.lastSentAt : null,
          lastError: typeof row.lastError === "string" ? row.lastError : null,
          lastErrorAt: typeof row.lastErrorAt === "string" ? row.lastErrorAt : null
        };
        memoryStatus = status;
      }
    } catch {
      // Non-fatal
    }
  }
  return {
    configured: missing.length === 0,
    missing,
    recipientMasked: missing.length === 0 ? maskEmailAddress(smtp.to) : null,
    lastSentAt: status.lastSentAt,
    lastError: status.lastError,
    lastErrorAt: status.lastErrorAt
  };
}

async function loadEmailFiltersFromDb(): Promise<EmailNotificationFilters> {
  try {
    const r = await query<{ value_json: { emailNotifications?: unknown } | null }>(
      `SELECT value_json FROM app_settings WHERE key = 'general'`
    );
    return normalizeEmailFilters(r.rows[0]?.value_json?.emailNotifications);
  } catch {
    return { ...DEFAULT_EMAIL_NOTIFICATION_FILTERS };
  }
}

export interface SendMailDeps {
  smtp?: AppConfig["smtp"];
  appUrl?: string;
  transport?: MailTransport;
  filters?: EmailNotificationFilters;
  timeoutMs?: number;
  retryDelayMs?: number;
  nowMs?: number;
  skipDedupe?: boolean;
  persistStatus?: boolean;
  logError?: (message: string) => void;
}

export interface EmailSendResult {
  sent: boolean;
  skippedReason?: "not_configured" | "filtered_out" | "deduped";
  error?: string;
  attempts: number;
  collapsedCount?: number;
  sentAt?: string;
}

async function executeSendWithRetry(
  message: EmailMessage,
  smtp: AppConfig["smtp"],
  deps: SendMailDeps
): Promise<{ ok: true; attempts: number; sentAt: string } | { ok: false; attempts: number; error: string }> {
  const transport = deps.transport ?? getOrCreateTransporter(smtp);
  const timeoutMs = deps.timeoutMs ?? SMTP_TIMEOUT_MS;
  const retryDelayMs = deps.retryDelayMs ?? EMAIL_RETRY_DELAY_MS;
  const persist = deps.persistStatus ?? true;

  let attempts = 0;
  let lastErr: unknown;

  while (attempts < 2) {
    attempts += 1;
    try {
      await sendWithTimeout(transport, message, timeoutMs);
      const sentAt = new Date(deps.nowMs ?? Date.now()).toISOString();
      await persistEmailStatus({ lastSentAt: sentAt, lastError: null, lastErrorAt: null }, persist);
      return { ok: true, attempts, sentAt };
    } catch (err) {
      lastErr = err;
      // Never retry authentication failures (535 / EAUTH)
      if (isSmtpAuthError(err)) break;
      if (attempts < 2 && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
  }

  const sanitized = sanitizeSmtpError(lastErr, smtp);
  const errAt = new Date(deps.nowMs ?? Date.now()).toISOString();
  await persistEmailStatus(
    {
      lastError: sanitized,
      lastErrorAt: errAt
    },
    persist
  );
  if (deps.logError) {
    deps.logError(sanitized);
  } else {
    void recordLog("warn", "email", `Email delivery failed: ${sanitized}`);
  }
  return { ok: false, attempts, error: sanitized };
}

export async function forwardNotificationEmail(
  input: ForwardNotificationInput,
  deps: SendMailDeps = {}
): Promise<EmailSendResult> {
  const smtp = deps.smtp ?? config.smtp;
  const missing = getMissingSmtpEnvVars(smtp);
  if (missing.length > 0) {
    return { sent: false, skippedReason: "not_configured", attempts: 0 };
  }

  const filters = deps.filters ?? (await loadEmailFiltersFromDb());
  const category = mapKindToEmailCategory(input.kind);
  if (!filters[category]) {
    return { sent: false, skippedReason: "filtered_out", attempts: 0 };
  }

  let collapsedCount = 0;
  if (!deps.skipDedupe) {
    const dedupe = checkEmailDedupe(input.kind, input.title, deps.nowMs ?? Date.now());
    if (!dedupe.send) {
      return { sent: false, skippedReason: "deduped", attempts: 0, collapsedCount: dedupe.collapsedCount };
    }
    collapsedCount = dedupe.collapsedCount;
  }

  const message = buildNotificationEmail(input, {
    appUrl: deps.appUrl ?? config.appUrl,
    smtp,
    now: new Date(deps.nowMs ?? Date.now()),
    collapsedCount
  });

  const result = await executeSendWithRetry(message, smtp, deps);
  if (result.ok) {
    return {
      sent: true,
      attempts: result.attempts,
      collapsedCount,
      sentAt: result.sentAt
    };
  }
  return {
    sent: false,
    error: result.error,
    attempts: result.attempts,
    collapsedCount
  };
}

export async function sendTestEmail(deps: SendMailDeps = {}): Promise<{
  ok: boolean;
  error?: string;
  sentAt?: string;
  status: EmailStatusDTO;
}> {
  const smtp = deps.smtp ?? config.smtp;
  const missing = getMissingSmtpEnvVars(smtp);
  if (missing.length > 0) {
    const status = await getEmailStatus(smtp);
    return {
      ok: false,
      error: `Email notifications are not configured. Missing: ${missing.join(", ")}`,
      status
    };
  }

  const message = buildNotificationEmail(
    {
      kind: "info",
      title: "Test email notification",
      message: "Gmail SMTP is configured correctly. Relay Studio alerts will arrive at this address."
    },
    {
      appUrl: deps.appUrl ?? config.appUrl,
      smtp,
      now: new Date(deps.nowMs ?? Date.now())
    }
  );

  const result = await executeSendWithRetry(message, smtp, deps);
  const status = await getEmailStatus(smtp);
  if (result.ok) {
    return { ok: true, sentAt: result.sentAt, status };
  }
  return { ok: false, error: result.error, status };
}
