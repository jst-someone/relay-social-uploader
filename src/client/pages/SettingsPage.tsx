import { useCallback, useEffect, useRef, useState } from "react";
import {
  Save,
  Download,
  Upload,
  Bell,
  FileText,
  RefreshCw,
  ShieldCheck,
  Mail,
  Send
} from "lucide-react";
import type {
  AppLogDTO,
  AppSettingsDTO,
  EmailNotificationFilters,
  EmailStatusDTO
} from "../../shared/types";
import { api } from "../api";
import { SchedulerStatusNote } from "../components/SchedulerStatusNote";
import { useToast } from "../components/Toast";

const DEFAULT_EMAIL_FILTERS: EmailNotificationFilters = {
  failed: true,
  reconnect: true,
  automation: true,
  published: true,
  info: false
};

const EMAIL_FILTER_ITEMS: Array<{
  key: keyof EmailNotificationFilters;
  label: string;
  hint: string;
}> = [
  {
    key: "failed",
    label: "Failed / needs-action",
    hint: "Upload failures, missing schedule times, and posts needing manual review."
  },
  {
    key: "reconnect",
    label: "Token expiring / reconnect needed",
    hint: "Alerts when a connected account requires re-authentication."
  },
  {
    key: "automation",
    label: "Scheduler / automation alerts",
    hint: "Automation queue activity and attention notices."
  },
  {
    key: "published",
    label: "Published",
    hint: "Confirmation when a video goes live or a TikTok draft is ready."
  },
  {
    key: "info",
    label: "Scheduled / routine info",
    hint: "General informational alerts (off by default to reduce noise)."
  }
];

export function SettingsPage({
  lastCronTickAt,
  lastCronAttemptAt,
  lastCronTickOk,
  lastCronErrors,
  onBrowserNotifsChanged,
  onTimezoneChanged
}: {
  lastCronTickAt?: string | null;
  lastCronAttemptAt?: string | null;
  lastCronTickOk?: boolean | null;
  lastCronErrors?: string[];
  onBrowserNotifsChanged?: (enabled: boolean) => void;
  onTimezoneChanged?: (tz: string) => void;
}) {
  const { notify } = useToast();
  const restoreRef = useRef<HTMLInputElement>(null);

  const [settings, setSettings] = useState<AppSettingsDTO>({
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Kolkata",
    r2BudgetGb: 10,
    autoCleanupEnabled: false,
    autoCleanupDays: 7,
    automationGlobalPaused: false,
    browserNotificationsEnabled: false,
    emailNotifications: { ...DEFAULT_EMAIL_FILTERS }
  });
  const [emailStatus, setEmailStatus] = useState<EmailStatusDTO | null>(null);
  const [lastCleanupAt, setLastCleanupAt] = useState<string | null>(null);
  const [testingEmail, setTestingEmail] = useState(false);
  const [testEmailResult, setTestEmailResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [logs, setLogs] = useState<AppLogDTO[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const emailFilters: EmailNotificationFilters = {
    ...DEFAULT_EMAIL_FILTERS,
    ...(settings.emailNotifications ?? {})
  };

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [sRes, lRes] = await Promise.all([api.getSettings(), api.getLogs(80)]);
      setSettings({
        ...sRes.settings,
        emailNotifications: {
          ...DEFAULT_EMAIL_FILTERS,
          ...(sRes.settings.emailNotifications ?? {})
        }
      });
      setEmailStatus(sRes.emailStatus ?? null);
      setLastCleanupAt(sRes.lastCleanupAt ?? null);
      onBrowserNotifsChanged?.(Boolean(sRes.settings.browserNotificationsEnabled));
      onTimezoneChanged?.(sRes.settings.timezone);
      setLogs(lRes.logs);
      setLoaded(true);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load settings.";
      setLoadError(msg);
      notify(msg, "error");
    }
  }, [notify, onBrowserNotifsChanged, onTimezoneChanged]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleSave = async () => {
    if (!loaded) return;
    setSaving(true);
    try {
      const res = await api.updateSettings(settings);
      setSettings({
        ...res.settings,
        emailNotifications: {
          ...DEFAULT_EMAIL_FILTERS,
          ...(res.settings.emailNotifications ?? {})
        }
      });
      if (res.emailStatus) setEmailStatus(res.emailStatus);
      onBrowserNotifsChanged?.(Boolean(res.settings.browserNotificationsEnabled));
      onTimezoneChanged?.(res.settings.timezone);
      notify("Settings saved.", "success");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Save failed.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleSendTestEmail = async () => {
    if (!loaded || testingEmail) return;
    setTestingEmail(true);
    setTestEmailResult(null);
    try {
      const res = await api.sendTestEmail();
      if (res.emailStatus) setEmailStatus(res.emailStatus);
      const msg = "Test email sent. Check your Gmail inbox (and Spam folder).";
      setTestEmailResult({ ok: true, message: msg });
      notify(msg, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to send test email.";
      setTestEmailResult({ ok: false, message: msg });
      notify(msg, "error");
      // Refresh status so lastError/lastErrorAt update cleanly
      try {
        const sRes = await api.getSettings();
        if (sRes.emailStatus) setEmailStatus(sRes.emailStatus);
      } catch {
        // Ignore refresh error
      }
    } finally {
      setTestingEmail(false);
    }
  };

  const handleTogglePush = async () => {
    if (!loaded) return;
    const prev = settings.browserNotificationsEnabled;
    if (prev) {
      setSettings((s) => ({ ...s, browserNotificationsEnabled: false }));
      onBrowserNotifsChanged?.(false);
      try {
        await api.updateSettings({ browserNotificationsEnabled: false });
        notify("Browser notifications disabled.", "info");
      } catch (err) {
        setSettings((s) => ({ ...s, browserNotificationsEnabled: prev }));
        onBrowserNotifsChanged?.(prev);
        notify(err instanceof Error ? err.message : "Failed to update notification setting.", "error");
      }
      return;
    }
    if (!("Notification" in window)) {
      notify("This browser does not support desktop notifications.", "error");
      return;
    }
    const perm = await Notification.requestPermission();
    const granted = perm === "granted";
    setSettings((s) => ({ ...s, browserNotificationsEnabled: granted }));
    onBrowserNotifsChanged?.(granted);
    try {
      await api.updateSettings({ browserNotificationsEnabled: granted });
      notify(granted ? "Browser notifications enabled." : "Permission declined.", granted ? "success" : "info");
    } catch (err) {
      setSettings((s) => ({ ...s, browserNotificationsEnabled: prev }));
      onBrowserNotifsChanged?.(prev);
      notify(err instanceof Error ? err.message : "Failed to save notification setting.", "error");
    }
  };

  const handleRestoreFile = async (file: File) => {
    if (!loaded) return;
    try {
      const text = await file.text();
      const rawParsed: unknown = JSON.parse(text);
      if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
        notify("Invalid backup JSON: expected a JSON object.", "error");
        return;
      }
      const parsed = rawParsed as Record<string, unknown>;
      const ruleCount = Array.isArray(parsed.automationRules) ? parsed.automationRules.length : 0;
      const folderCount = Array.isArray(parsed.folders) ? parsed.folders.length : 0;
      const tplCount = Array.isArray(parsed.templates) ? parsed.templates.length : 0;
      const slotCount = Array.isArray(parsed.scheduleSlots) ? parsed.scheduleSlots.length : 0;
      const note =
        ruleCount > 0
          ? `\n\nNote: ${ruleCount} automation rule(s) will be restored PAUSED with no attached accounts (attach accounts in Automation to enable them).`
          : "";
      if (
        !confirm(
          `Restore settings, ${folderCount} folder(s), ${tplCount} template(s), ${slotCount} slot(s), and ${ruleCount} automation rule(s) from "${file.name}"?${note}`
        )
      ) {
        return;
      }
      const result = await api.restoreBackup(parsed);
      notify(result.note || "Backup restored (tokens excluded).", "success");
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Invalid backup JSON.", "error");
    }
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-ink">Settings</h1>
        <p className="mt-1 text-sm text-ink-secondary">
          Timezone, Backblaze B2 storage cleanup policy, browser alerts, token-free backups, and sanitized logs.
        </p>
        <div className="mt-2">
          <SchedulerStatusNote
            lastCronTickAt={lastCronTickAt}
            lastAttemptAt={lastCronAttemptAt}
            lastTickOk={lastCronTickOk}
            lastErrors={lastCronErrors}
          />
        </div>
      </div>

      {loadError && (
        <div className="studio-card border-rose-500/40 bg-rose-500/5 p-4 flex flex-wrap items-center justify-between gap-3 text-xs">
          <span className="text-rose-500">Could not load saved settings: {loadError}. Saving is disabled to protect your config.</span>
          <button type="button" onClick={() => void load()} className="studio-btn-secondary text-xs">
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      )}

      {/* General Settings */}
      <div className="studio-card p-5 space-y-4">
        <h2 className="text-sm font-semibold text-ink">General & storage policy</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label className="studio-label">Display timezone (IANA)</label>
            <input
              type="text"
              disabled={!loaded}
              value={settings.timezone}
              onChange={(e) => setSettings((s) => ({ ...s, timezone: e.target.value }))}
              placeholder="Asia/Kolkata"
              className="studio-input font-mono text-xs"
            />
          </div>
          <div className="space-y-1.5">
            <label className="studio-label">Backblaze B2 storage budget (GB)</label>
            <input
              type="number"
              disabled={!loaded}
              min={1}
              max={10000}
              value={settings.r2BudgetGb}
              onChange={(e) => setSettings((s) => ({ ...s, r2BudgetGb: Number(e.target.value) || 10 }))}
              className="studio-input font-mono text-xs"
            />
          </div>
        </div>

        <div className="grid gap-3 sm:grid-cols-2 pt-1">
          <label className="flex items-start gap-2.5 rounded-lg border border-border bg-surface-elevated p-3 cursor-pointer text-xs">
            <input
              type="checkbox"
              disabled={!loaded}
              checked={settings.autoCleanupEnabled && settings.autoCleanupDays > 0}
              onChange={(e) => {
                const checked = e.target.checked;
                setSettings((s) => ({
                  ...s,
                  autoCleanupEnabled: checked,
                  autoCleanupDays: checked ? (s.autoCleanupDays > 0 ? s.autoCleanupDays : 14) : s.autoCleanupDays
                }));
              }}
              className="mt-0.5 accent-accent"
            />
            <div className="space-y-0.5">
              <p className="font-medium text-ink">
                Published-video auto-cleanup:{" "}
                <span className={settings.autoCleanupEnabled && settings.autoCleanupDays > 0 ? "text-emerald-500" : "text-ink-muted"}>
                  {settings.autoCleanupEnabled && settings.autoCleanupDays > 0 ? `ON (${settings.autoCleanupDays}d)` : "OFF"}
                </span>
              </p>
              <p className="text-[11px] text-ink-muted">
                {settings.autoCleanupEnabled && settings.autoCleanupDays > 0
                  ? `Deletes completed files after ${settings.autoCleanupDays}d. Never deletes videos marked Keep.`
                  : "Published videos stay in B2 until you delete them."}
              </p>
              <p className="font-mono text-[10px] text-ink-muted">
                Last cleanup: {lastCleanupAt ? new Date(lastCleanupAt).toLocaleString() : "never"}
              </p>
            </div>
          </label>
          <div className="space-y-1.5">
            <label className="studio-label">Published-video cleanup (days, 0 = OFF)</label>
            <input
              type="number"
              disabled={!loaded}
              min={0}
              max={365}
              value={settings.autoCleanupDays}
              onChange={(e) => {
                const days = Math.max(0, Math.min(365, Number(e.target.value) || 0));
                setSettings((s) => ({
                  ...s,
                  autoCleanupDays: days,
                  autoCleanupEnabled: days > 0 ? s.autoCleanupEnabled : false
                }));
              }}
              className="studio-input font-mono text-xs"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-border">
          <button type="button" disabled={!loaded} onClick={handleTogglePush} className="studio-btn-secondary text-xs">
            <Bell className="h-3.5 w-3.5" />
            {settings.browserNotificationsEnabled ? "Disable browser alerts" : "Enable browser notifications"}
          </button>
          <button type="button" disabled={!loaded || saving} onClick={handleSave} className="studio-btn-primary text-xs">
            <Save className="h-3.5 w-3.5" />
            {saving ? "Saving..." : !loaded ? "Loading..." : "Save settings"}
          </button>
        </div>
      </div>

      {/* Email Notifications (Gmail HTTPS Webhook / SMTP) */}
      <div className="studio-card p-5 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <Mail className="h-4 w-4 text-ink-secondary mt-0.5 shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-ink">Email notifications</h2>
              <p className="text-xs text-ink-muted">
                Forwards in-site alerts to Gmail even when Relay Studio is closed. Uses Google Apps Script (HTTPS) on Render Free, or Gmail SMTP on paid/local setups.
              </p>
            </div>
          </div>
          <span
            className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
              emailStatus?.configured
                ? "bg-emerald-500/15 text-emerald-500"
                : "bg-amber-500/15 text-amber-500"
            }`}
          >
            {!loaded
              ? "Checking..."
              : emailStatus?.configured
                ? emailStatus.mode === "webhook"
                  ? "Configured (HTTPS)"
                  : "Configured (SMTP)"
                : "Not configured"}
          </span>
        </div>

        <div className="rounded-lg border border-border bg-surface-elevated p-3 text-xs space-y-1">
          {!loaded ? (
            <p className="text-ink-muted">Loading email notification status...</p>
          ) : emailStatus?.configured ? (
            <>
              <p className="text-ink">
                Status:{" "}
                <span className="font-medium text-emerald-500">
                  Active ({emailStatus.mode === "webhook" ? "Google Apps Script HTTPS" : "Gmail SMTP"})
                </span>
                {emailStatus.recipientMasked ? (
                  <>
                    {" "}
                    &middot; Recipient:{" "}
                    <span className="font-mono text-[11px] text-ink-secondary">{emailStatus.recipientMasked}</span>
                  </>
                ) : null}
              </p>
              <p className="font-mono text-[11px] text-ink-muted">
                Last sent: {emailStatus.lastSentAt ? new Date(emailStatus.lastSentAt).toLocaleString() : "never"}
              </p>
              {emailStatus.lastError ? (
                <p className="font-mono text-[11px] text-rose-400 break-words">
                  Last error{emailStatus.lastErrorAt ? ` (${new Date(emailStatus.lastErrorAt).toLocaleString()})` : ""}:{" "}
                  {emailStatus.lastError}
                </p>
              ) : null}
            </>
          ) : (
            <>
              <p className="font-medium text-ink">Email notifications: not configured</p>
              <p className="text-ink-muted">
                In-site notifications continue working normally. Set these environment variables on Render to enable Gmail alerts (use Google Apps Script on Render Free — SMTP ports 25/465/587 are blocked on free plans):
              </p>
              <p className="font-mono text-[11px] text-amber-500">
                Missing: {emailStatus?.missing.length ? emailStatus.missing.join(", ") : "GMAIL_WEBHOOK_URL, GMAIL_WEBHOOK_SECRET"}
              </p>
            </>
          )}
        </div>

        <div className="grid gap-2.5 sm:grid-cols-2">
          {EMAIL_FILTER_ITEMS.map((item) => (
            <label
              key={item.key}
              className="flex items-start gap-2.5 rounded-lg border border-border bg-surface-elevated p-3 cursor-pointer text-xs"
            >
              <input
                type="checkbox"
                disabled={!loaded}
                checked={emailFilters[item.key]}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setSettings((s) => ({
                    ...s,
                    emailNotifications: {
                      ...DEFAULT_EMAIL_FILTERS,
                      ...(s.emailNotifications ?? {}),
                      [item.key]: checked
                    }
                  }));
                }}
                className="mt-0.5 accent-accent"
              />
              <div className="space-y-0.5">
                <p className="font-medium text-ink">{item.label}</p>
                <p className="text-[11px] text-ink-muted">{item.hint}</p>
              </div>
            </label>
          ))}
        </div>

        {testEmailResult ? (
          <div
            className={`rounded-lg border px-3 py-2 text-xs break-words ${
              testEmailResult.ok
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-500"
                : "border-rose-500/30 bg-rose-500/10 text-rose-400"
            }`}
          >
            {testEmailResult.message}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-border">
          <button
            type="button"
            disabled={!loaded || !emailStatus?.configured || testingEmail}
            onClick={() => void handleSendTestEmail()}
            className="studio-btn-secondary text-xs"
          >
            <Send className="h-3.5 w-3.5" />
            {testingEmail ? "Sending test..." : "Send test email"}
          </button>
          <button type="button" disabled={!loaded || saving} onClick={handleSave} className="studio-btn-primary text-xs">
            <Save className="h-3.5 w-3.5" />
            {saving ? "Saving..." : !loaded ? "Loading..." : "Save settings"}
          </button>
        </div>
      </div>

      {/* Backup & Restore */}
      <div className="studio-card p-5 space-y-3">
        <div className="flex items-start gap-2.5">
          <ShieldCheck className="h-4 w-4 text-emerald-500 mt-0.5" />
          <div>
            <h2 className="text-sm font-semibold text-ink">Backup & restore</h2>
            <p className="text-xs text-ink-muted">
              Exports settings, folders, templates, schedule slots, and automation rules as JSON. OAuth tokens and secrets are strictly excluded.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 pt-1">
          <a href="/api/settings/backup" className="studio-btn-secondary text-xs">
            <Download className="h-3.5 w-3.5" />
            Download backup JSON
          </a>
          <input
            ref={restoreRef}
            type="file"
            accept="application/json"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void handleRestoreFile(f);
              e.target.value = "";
            }}
          />
          <button type="button" disabled={!loaded} onClick={() => restoreRef.current?.click()} className="studio-btn-secondary text-xs">
            <Upload className="h-3.5 w-3.5" />
            Restore backup JSON
          </button>
          <button
            type="button"
            disabled={!loaded || saving}
            onClick={async () => {
              if (!confirm("Re-encrypt all stored OAuth tokens with the active TOKEN_ENC_KEY and AAD binding (v2)?")) return;
              setSaving(true);
              try {
                const res = await api.reencryptTokens();
                notify(
                  res.failed > 0
                    ? `Re-encrypted ${res.reencrypted} account(s); ${res.failed} failed (check logs).`
                    : `Re-encrypted ${res.reencrypted} account(s) to v2 AAD format.`,
                  res.failed > 0 ? "info" : "success"
                );
              } catch (err) {
                notify(err instanceof Error ? err.message : "Re-encryption failed.", "error");
              } finally {
                setSaving(false);
              }
            }}
            className="studio-btn-secondary text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            Re-encrypt tokens
          </button>
        </div>
      </div>

      {/* Sanitized Logs */}
      <div className="studio-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3.5">
          <div className="flex items-center gap-2">
            <FileText className="h-4 w-4 text-ink-secondary" />
            <h2 className="text-sm font-semibold text-ink">Sanitized logs (tokens redacted)</h2>
          </div>
          <div className="flex items-center gap-2">
            <button type="button" onClick={load} className="studio-btn-ghost py-1 px-2 text-xs">
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>
            <a href="/api/settings/logs?download=1&limit=500" className="studio-btn-secondary py-1 px-2.5 text-xs">
              <Download className="h-3.5 w-3.5" />
              Download logs
            </a>
          </div>
        </div>
        <div className="max-h-72 overflow-y-auto overflow-x-auto divide-y divide-border font-mono text-[11px]">
          {logs.length === 0 ? (
            <p className="p-6 text-center text-ink-muted font-sans text-xs">No log entries recorded yet.</p>
          ) : (
            logs.map((l) => (
              <div key={l.id} className="px-4 py-2.5 flex flex-wrap sm:flex-nowrap gap-x-3 gap-y-1 items-start">
                <span className="text-ink-muted shrink-0">
                  {new Date(l.createdAt).toLocaleTimeString()}
                </span>
                <span
                  className={`uppercase font-semibold shrink-0 w-10 ${
                    l.level === "error" ? "text-rose-400" : l.level === "warn" ? "text-amber-400" : "text-ink-secondary"
                  }`}
                >
                  {l.level}
                </span>
                <span className="text-ink-muted shrink-0">[{l.scope}]</span>
                <span className="text-ink break-words min-w-0 w-full sm:w-auto sm:flex-1">{l.message}</span>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
