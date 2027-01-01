import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { query, withTransaction } from "../db.js";
import {
  DEFAULT_EMAIL_NOTIFICATION_FILTERS,
  getEmailStatus,
  normalizeEmailFilters,
  sendTestEmail
} from "../email.js";
import type { AppLogDTO, AppSettingsDTO } from "../../shared/types.js";

export const settingsRouter = Router();
settingsRouter.use(requireAuth);

const DEFAULT_SETTINGS: AppSettingsDTO = {
  timezone: "Asia/Kolkata",
  r2BudgetGb: 10,
  autoCleanupEnabled: false,
  autoCleanupDays: 7,
  automationGlobalPaused: false,
  browserNotificationsEnabled: false,
  emailNotifications: { ...DEFAULT_EMAIL_NOTIFICATION_FILTERS }
};

function mergeSettings(raw: Partial<AppSettingsDTO> | undefined): AppSettingsDTO {
  return {
    ...DEFAULT_SETTINGS,
    ...(raw ?? {}),
    emailNotifications: normalizeEmailFilters(raw?.emailNotifications)
  };
}

settingsRouter.get("/", async (_req, res) => {
  const [result, schedResult, emailStatus] = await Promise.all([
    query<{ value_json: Partial<AppSettingsDTO> }>(
      `SELECT value_json FROM app_settings WHERE key = 'general'`
    ),
    query<{ value_json: { lastCleanupAt?: string | null } | null }>(
      `SELECT value_json FROM app_settings WHERE key = 'scheduler_status'`
    ),
    getEmailStatus()
  ]);
  const lastCleanupAt = schedResult.rows[0]?.value_json?.lastCleanupAt ?? null;
  res.json({ settings: mergeSettings(result.rows[0]?.value_json), emailStatus, lastCleanupAt });
});

const emailFiltersSchema = z.object({
  failed: z.boolean().optional(),
  reconnect: z.boolean().optional(),
  automation: z.boolean().optional(),
  published: z.boolean().optional(),
  info: z.boolean().optional()
});

const patchSchema = z.object({
  timezone: z.string().min(1).max(64).optional(),
  r2BudgetGb: z.number().min(1).max(10_000).optional(),
  autoCleanupEnabled: z.boolean().optional(),
  autoCleanupDays: z.number().int().min(0).max(365).optional(),
  automationGlobalPaused: z.boolean().optional(),
  browserNotificationsEnabled: z.boolean().optional(),
  emailNotifications: emailFiltersSchema.optional()
});

settingsRouter.patch("/", async (req, res) => {
  const parsed = patchSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid settings values." });
    return;
  }
  if (parsed.data.timezone !== undefined) {
    const { isValidTimeZone } = await import("../scheduler.js");
    if (!isValidTimeZone(parsed.data.timezone)) {
      res.status(400).json({ error: `Invalid IANA timezone "${parsed.data.timezone}".` });
      return;
    }
  }
  const existing = await query<{ value_json: Partial<AppSettingsDTO> }>(
    `SELECT value_json FROM app_settings WHERE key = 'general'`
  );
  const current = mergeSettings(existing.rows[0]?.value_json);
  const merged: AppSettingsDTO = {
    ...current,
    ...parsed.data,
    emailNotifications: normalizeEmailFilters({
      ...current.emailNotifications,
      ...(parsed.data.emailNotifications ?? {})
    })
  };
  await query(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES ('general', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [JSON.stringify(merged)]
  );
  const emailStatus = await getEmailStatus();
  res.json({ settings: merged, emailStatus });
});

settingsRouter.post("/test-email", async (_req, res) => {
  const result = await sendTestEmail();
  if (result.ok) {
    res.json({ ok: true, sentAt: result.sentAt, emailStatus: result.status });
    return;
  }
  const statusCode = result.status.configured ? 502 : 400;
  res.status(statusCode).json({
    ok: false,
    error: result.error || "Failed to send test email.",
    emailStatus: result.status
  });
});

// Downloadable sanitized logs (NO tokens or secrets)
settingsRouter.get("/logs", async (req, res) => {
  const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 200)));
  const result = await query<{
    id: string;
    level: AppLogDTO["level"];
    scope: string;
    message: string;
    meta_json: Record<string, unknown>;
    created_at: Date;
  }>(`SELECT * FROM app_logs ORDER BY created_at DESC LIMIT $1`, [limit]);

  const logs: AppLogDTO[] = result.rows.map((r) => ({
    id: Number(r.id),
    level: r.level,
    scope: r.scope,
    message: r.message,
    meta: r.meta_json ?? {},
    createdAt: r.created_at.toISOString()
  }));

  if (req.query.download === "1") {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Content-Disposition", `attachment; filename="relay-logs-${new Date().toISOString().slice(0, 10)}.json"`);
    res.send(JSON.stringify(logs, null, 2));
    return;
  }
  res.json({ logs });
});

// Backup export: settings, folders, templates, schedule_slots, automation_rules (EXCLUDES ALL TOKENS)
settingsRouter.get("/backup", async (_req, res) => {
  const [settingsRes, foldersRes, templatesRes, slotsRes, rulesRes] = await Promise.all([
    query(`SELECT value_json FROM app_settings WHERE key = 'general'`),
    query<{ id: string; name: string; description: string | null; color: string }>(
      `SELECT id, name, description, color FROM folders ORDER BY name ASC`
    ),
    query<{ id: string; name: string; kind: string; platform: string | null; body: string; hashtags: string[] }>(
      `SELECT id, name, kind, platform, body, hashtags FROM templates ORDER BY name ASC`
    ),
    query<{ id: string; label: string | null; day_of_week: number | null; time_of_day: string; timezone: string; platforms: string[]; enabled: boolean }>(
      `SELECT id, label, day_of_week, time_of_day, timezone, platforms, enabled FROM schedule_slots`
    ),
    query<{
      id: string;
      name: string;
      folder_id: string;
      template_id: string | null;
      use_ai: boolean;
      allow_unreviewed_ai: boolean;
      default_ai_generated: boolean;
      slot_ids: string[];
      paused: boolean;
    }>(
      `SELECT id, name, folder_id, template_id, use_ai, allow_unreviewed_ai, default_ai_generated, slot_ids, paused FROM automation_rules`
    )
  ]);

  const folderNameById = new Map(foldersRes.rows.map((f) => [f.id, f.name]));
  const templateNameById = new Map(templatesRes.rows.map((t) => [t.id, t.name]));
  const slotKeyById = new Map(
    slotsRes.rows.map((s) => [
      s.id,
      { day_of_week: s.day_of_week, time_of_day: s.time_of_day, timezone: s.timezone }
    ])
  );

  const portableRules = rulesRes.rows.map((r) => ({
    name: r.name,
    folder_name: folderNameById.get(r.folder_id) ?? null,
    template_name: r.template_id ? templateNameById.get(r.template_id) ?? null : null,
    use_ai: r.use_ai,
    allow_unreviewed_ai: r.allow_unreviewed_ai,
    default_ai_generated: r.default_ai_generated,
    slot_keys: (r.slot_ids ?? []).map((sid) => slotKeyById.get(sid)).filter(Boolean),
    paused: true
  }));

  const backup = {
    version: 3,
    exportedAt: new Date().toISOString(),
    note: "Tokens and account credentials are strictly excluded from Relay backups. Restored automation rules start paused with no attached accounts.",
    settings: mergeSettings(settingsRes.rows[0]?.value_json),
    folders: foldersRes.rows,
    templates: templatesRes.rows,
    scheduleSlots: slotsRes.rows,
    automationRules: portableRules
  };

  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Disposition", `attachment; filename="relay-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.send(JSON.stringify(backup, null, 2));
});

// Backup restore (settings, folders, templates, slots, paused automation rules — never touches social_accounts/tokens)
settingsRouter.post("/restore", async (req, res) => {
  const payload = req.body as {
    settings?: Partial<AppSettingsDTO>;
    folders?: Array<{ name: string; description?: string | null; color?: string }>;
    templates?: Array<{ name: string; kind?: string; platform?: string | null; body: string; hashtags?: string[] }>;
    scheduleSlots?: Array<{ label?: string | null; day_of_week?: number | null; time_of_day: string; timezone?: string; platforms?: string[]; enabled?: boolean }>;
    automationRules?: Array<{
      name?: string;
      folder_name?: string | null;
      template_name?: string | null;
      use_ai?: boolean;
      allow_unreviewed_ai?: boolean;
      default_ai_generated?: boolean;
      slot_keys?: Array<{ day_of_week?: number | null; time_of_day?: string; timezone?: string }>;
    }>;
  };
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    res.status(400).json({ error: "Invalid backup JSON: expected a JSON object." });
    return;
  }

  const { isValidTimeZone } = await import("../scheduler.js");
  const restored = {
    settings: false,
    folders: 0,
    templates: 0,
    scheduleSlots: 0,
    automationRules: 0,
    skippedInvalidSlots: 0,
    skippedAutomationRules: 0
  };

  const warnings: string[] = [];

  await withTransaction(async (client) => {
    if (payload.settings && typeof payload.settings === "object" && !Array.isArray(payload.settings)) {
      const raw = payload.settings as Record<string, unknown>;
      const next: AppSettingsDTO = { ...DEFAULT_SETTINGS };
      if (raw.timezone !== undefined) {
        const tzCheck = patchSchema.shape.timezone.safeParse(raw.timezone);
        if (tzCheck.success && tzCheck.data && isValidTimeZone(tzCheck.data)) {
          next.timezone = tzCheck.data;
        } else {
          warnings.push(`Ignored invalid settings.timezone "${String(raw.timezone)}"; used default.`);
        }
      }
      if (raw.r2BudgetGb !== undefined) {
        const check = patchSchema.shape.r2BudgetGb.safeParse(raw.r2BudgetGb);
        if (check.success && check.data !== undefined) next.r2BudgetGb = check.data;
        else warnings.push(`Ignored invalid settings.r2BudgetGb; used default.`);
      }
      if (raw.autoCleanupEnabled !== undefined) {
        const check = patchSchema.shape.autoCleanupEnabled.safeParse(raw.autoCleanupEnabled);
        if (check.success && check.data !== undefined) next.autoCleanupEnabled = check.data;
        else warnings.push(`Ignored invalid settings.autoCleanupEnabled; used default.`);
      }
      if (raw.autoCleanupDays !== undefined) {
        const check = patchSchema.shape.autoCleanupDays.safeParse(raw.autoCleanupDays);
        if (check.success && check.data !== undefined) next.autoCleanupDays = check.data;
        else warnings.push(`Ignored invalid settings.autoCleanupDays; used default.`);
      }
      if (raw.automationGlobalPaused !== undefined) {
        const check = patchSchema.shape.automationGlobalPaused.safeParse(raw.automationGlobalPaused);
        if (check.success && check.data !== undefined) next.automationGlobalPaused = check.data;
        else warnings.push(`Ignored invalid settings.automationGlobalPaused; used default.`);
      }
      if (raw.browserNotificationsEnabled !== undefined) {
        const check = patchSchema.shape.browserNotificationsEnabled.safeParse(raw.browserNotificationsEnabled);
        if (check.success && check.data !== undefined) next.browserNotificationsEnabled = check.data;
        else warnings.push(`Ignored invalid settings.browserNotificationsEnabled; used default.`);
      }
      if (raw.emailNotifications !== undefined) {
        const check = emailFiltersSchema.safeParse(raw.emailNotifications);
        if (check.success && check.data !== undefined) {
          next.emailNotifications = normalizeEmailFilters(check.data);
        } else {
          warnings.push(`Ignored invalid settings.emailNotifications; used defaults.`);
        }
      }
      await client.query(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES ('general', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
        [JSON.stringify(next)]
      );
      restored.settings = true;
    }
    for (const f of payload.folders ?? []) {
      if (!f || typeof f.name !== "string" || !f.name.trim()) continue;
      const ins = await client.query(
        `INSERT INTO folders (name, description, color) VALUES ($1, $2, $3) ON CONFLICT (name) DO NOTHING`,
        [f.name.trim(), f.description ?? null, f.color ?? "#6B7280"]
      );
      if (ins.rowCount) restored.folders += ins.rowCount;
    }
    for (const t of payload.templates ?? []) {
      if (!t || typeof t.name !== "string" || !t.name.trim() || typeof t.body !== "string" || !t.body) continue;
      const ins = await client.query(
        `INSERT INTO templates (name, kind, platform, body, hashtags)
         SELECT $1, $2, $3, $4, $5::text[]
         WHERE NOT EXISTS (SELECT 1 FROM templates WHERE name = $1 AND body = $4)`,
        [t.name.trim(), t.kind === "ai_prompt" ? "ai_prompt" : "caption", t.platform ?? null, t.body, t.hashtags ?? []]
      );
      if (ins.rowCount) restored.templates += ins.rowCount;
    }
    for (const s of payload.scheduleSlots ?? []) {
      if (!s || !s.time_of_day || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time_of_day)) {
        restored.skippedInvalidSlots++;
        warnings.push("Skipped an invalid schedule slot (bad time_of_day).");
        continue;
      }
      const tz = s.timezone || "UTC";
      if (!isValidTimeZone(tz)) {
        restored.skippedInvalidSlots++;
        warnings.push(`Skipped schedule slot ${s.time_of_day} with invalid timezone "${tz}".`);
        continue;
      }
      const platforms = Array.isArray(s.platforms) && s.platforms.length > 0
        ? [...s.platforms].sort()
        : ["facebook", "instagram", "tiktok", "youtube"];
      const enabled = s.enabled !== false;
      const ins = await client.query(
        `INSERT INTO schedule_slots (label, day_of_week, time_of_day, timezone, platforms, enabled)
         SELECT $1, $2, $3, $4, $5::text[], $6
         WHERE NOT EXISTS (
           SELECT 1 FROM schedule_slots
           WHERE day_of_week IS NOT DISTINCT FROM $2
             AND time_of_day = $3
             AND timezone = $4
             AND enabled = $6
             AND (SELECT array_agg(p ORDER BY p) FROM unnest(platforms) p) = (SELECT array_agg(p ORDER BY p) FROM unnest($5::text[]) p)
         )`,
        [s.label ?? null, s.day_of_week ?? null, s.time_of_day, tz, platforms, enabled]
      );
      if (ins.rowCount) restored.scheduleSlots += ins.rowCount;
    }

    // Restore automation rules safely as PAUSED with empty account_ids (no auto-posting until user attaches accounts)
    if (Array.isArray(payload.automationRules) && payload.automationRules.length > 0) {
      const fRows = await client.query<{ id: string; name: string }>(`SELECT id, name FROM folders`);
      const tRows = await client.query<{ id: string; name: string }>(`SELECT id, name FROM templates`);
      const sRows = await client.query<{
        id: string;
        day_of_week: number | null;
        time_of_day: string;
        timezone: string;
        platforms: string[];
        enabled: boolean;
      }>(`SELECT id, day_of_week, time_of_day, timezone, platforms, enabled FROM schedule_slots`);
      const folderIdByName = new Map(fRows.rows.map((r) => [r.name.trim().toLowerCase(), r.id]));
      const templateIdByName = new Map<string, string>();
      const ambiguousTemplates = new Set<string>();
      for (const r of tRows.rows) {
        const key = r.name.trim().toLowerCase();
        if (templateIdByName.has(key)) {
          ambiguousTemplates.add(key);
        } else {
          templateIdByName.set(key, r.id);
        }
      }
      const slotIdByKey = new Map<string, string>();
      for (const r of sRows.rows) {
        const baseKey = `${r.day_of_week ?? "*"}|${r.time_of_day}|${r.timezone}`;
        const fullKey = `${baseKey}|${[...(r.platforms ?? [])].sort().join(",")}|${r.enabled ? "1" : "0"}`;
        slotIdByKey.set(fullKey, r.id);
        if (!slotIdByKey.has(baseKey)) slotIdByKey.set(baseKey, r.id);
      }

      for (const r of payload.automationRules) {
        if (!r || typeof r.name !== "string" || !r.name.trim()) {
          restored.skippedAutomationRules++;
          warnings.push("Skipped an automation rule with a missing name.");
          continue;
        }
        if (typeof r.folder_name !== "string" || !r.folder_name.trim()) {
          restored.skippedAutomationRules++;
          warnings.push(`Skipped legacy automation rule "${r.name}" because it has no folder_name (recreate it manually).`);
          continue;
        }
        const folderId = folderIdByName.get(r.folder_name.trim().toLowerCase());
        if (!folderId) {
          restored.skippedAutomationRules++;
          warnings.push(`Skipped automation rule "${r.name}": folder "${r.folder_name}" was not found.`);
          continue;
        }
        let templateId: string | null = null;
        if (typeof r.template_name === "string" && r.template_name.trim()) {
          const tKey = r.template_name.trim().toLowerCase();
          if (ambiguousTemplates.has(tKey)) {
            warnings.push(`Automation rule "${r.name}": template name "${r.template_name}" matched multiple templates; attach one manually.`);
          } else {
            templateId = templateIdByName.get(tKey) ?? null;
          }
        }
        const slotIds = Array.isArray(r.slot_keys)
          ? r.slot_keys
              .map((k) => {
                if (!k || typeof k.time_of_day !== "string") return undefined;
                const baseKey = `${k.day_of_week ?? "*"}|${k.time_of_day}|${k.timezone || "UTC"}`;
                const rec = k as { platforms?: string[]; enabled?: boolean };
                if (Array.isArray(rec.platforms) || typeof rec.enabled === "boolean") {
                  const fullKey = `${baseKey}|${[...(rec.platforms ?? [])].sort().join(",")}|${rec.enabled === false ? "0" : "1"}`;
                  return slotIdByKey.get(fullKey) ?? slotIdByKey.get(baseKey);
                }
                return slotIdByKey.get(baseKey);
              })
              .filter((id): id is string => Boolean(id))
          : [];
        const ins = await client.query(
          `INSERT INTO automation_rules (
             name, folder_id, account_ids, template_id,
             use_ai, allow_unreviewed_ai, default_ai_generated, slot_ids, paused
           )
           SELECT $1, $2, ARRAY[]::uuid[], $3, $4, $5, $6, $7::uuid[], TRUE
           WHERE NOT EXISTS (SELECT 1 FROM automation_rules WHERE name = $1)`,
          [
            r.name.trim(),
            folderId,
            templateId,
            Boolean(r.use_ai),
            Boolean(r.allow_unreviewed_ai),
            Boolean(r.default_ai_generated),
            slotIds
          ]
        );
        if (ins.rowCount) {
          restored.automationRules += ins.rowCount;
        } else {
          restored.skippedAutomationRules++;
          warnings.push(`Skipped duplicate automation rule "${r.name.trim()}" (already exists).`);
        }
      }
    }
  });

  const noteParts: string[] = [];
  if (warnings.length > 0) {
    noteParts.push(...warnings);
  }
  if (restored.automationRules > 0) {
    noteParts.push(`${restored.automationRules} automation rule(s) restored paused — attach connected accounts in Automation to enable them.`);
  }
  if (restored.skippedAutomationRules > 0) {
    noteParts.push(`${restored.skippedAutomationRules} legacy/unmatched automation rule(s) skipped (missing folder name).`);
  }

  res.json({ ok: true, restored, warnings, note: noteParts.length > 0 ? noteParts.join(" ") : undefined });
});

// Re-encrypt stored OAuth tokens into v2 (AAD-bound to platform:platform_account_id) with active TOKEN_ENC_KEY
settingsRouter.post("/reencrypt-tokens", async (_req, res) => {
  const { config } = await import("../config.js");
  const { decryptToken, encryptToken } = await import("../crypto.js");
  const rows = await query<{
    id: string;
    platform: string;
    platform_account_id: string;
    access_token_enc: string;
    refresh_token_enc: string | null;
  }>(`SELECT id, platform, platform_account_id, access_token_enc, refresh_token_enc FROM social_accounts`);

  let reencrypted = 0;
  let failed = 0;
  for (const row of rows.rows) {
    const aad = `${row.platform}:${row.platform_account_id}`;
    try {
      const accessPlain = decryptToken(row.access_token_enc, config.tokenEncKey, aad);
      const refreshPlain = row.refresh_token_enc
        ? decryptToken(row.refresh_token_enc, config.tokenEncKey, aad)
        : null;
      const newAccess = encryptToken(accessPlain, config.tokenEncKey, aad);
      const newRefresh = refreshPlain ? encryptToken(refreshPlain, config.tokenEncKey, aad) : null;
      const upd = await query(
        `UPDATE social_accounts
         SET access_token_enc = $2, refresh_token_enc = $3, updated_at = NOW()
         WHERE id = $1
           AND access_token_enc = $4
           AND refresh_token_enc IS NOT DISTINCT FROM $5`,
        [row.id, newAccess, newRefresh, row.access_token_enc, row.refresh_token_enc]
      );
      if (upd.rowCount && upd.rowCount > 0) reencrypted++;
    } catch (err) {
      failed++;
      console.warn(`[settings] Token re-encryption skipped for ${row.id}:`, err instanceof Error ? err.message : err);
    }
  }
  res.json({ ok: true, reencrypted, failed });
});
