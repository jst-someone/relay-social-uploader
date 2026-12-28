import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { query, withTransaction } from "../db.js";
import type { AppLogDTO, AppSettingsDTO } from "../../shared/types.js";

export const settingsRouter = Router();
settingsRouter.use(requireAuth);

const DEFAULT_SETTINGS: AppSettingsDTO = {
  timezone: "Asia/Kolkata",
  r2BudgetGb: 10,
  autoCleanupEnabled: false,
  autoCleanupDays: 7,
  automationGlobalPaused: false,
  browserNotificationsEnabled: false
};

settingsRouter.get("/", async (_req, res) => {
  const result = await query<{ value_json: Partial<AppSettingsDTO> }>(
    `SELECT value_json FROM app_settings WHERE key = 'general'`
  );
  res.json({ settings: { ...DEFAULT_SETTINGS, ...(result.rows[0]?.value_json ?? {}) } });
});

const patchSchema = z.object({
  timezone: z.string().min(1).max(64).optional(),
  r2BudgetGb: z.number().min(1).max(10_000).optional(),
  autoCleanupEnabled: z.boolean().optional(),
  autoCleanupDays: z.number().int().min(1).max(365).optional(),
  automationGlobalPaused: z.boolean().optional(),
  browserNotificationsEnabled: z.boolean().optional()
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
  const merged = { ...DEFAULT_SETTINGS, ...(existing.rows[0]?.value_json ?? {}), ...parsed.data };
  await query(
    `INSERT INTO app_settings (key, value_json, updated_at)
     VALUES ('general', $1::jsonb, NOW())
     ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
    [JSON.stringify(merged)]
  );
  res.json({ settings: merged });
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
    query(`SELECT id, name, description, color FROM folders ORDER BY name ASC`),
    query(`SELECT id, name, kind, platform, body, hashtags FROM templates ORDER BY name ASC`),
    query(`SELECT id, label, day_of_week, time_of_day, timezone, platforms, enabled FROM schedule_slots`),
    query(`SELECT id, name, folder_id, template_id, use_ai, allow_unreviewed_ai, default_ai_generated, slot_ids, paused FROM automation_rules`)
  ]);

  const backup = {
    version: 2,
    exportedAt: new Date().toISOString(),
    note: "Tokens and account credentials are strictly excluded from Relay backups.",
    settings: settingsRes.rows[0]?.value_json ?? DEFAULT_SETTINGS,
    folders: foldersRes.rows,
    templates: templatesRes.rows,
    scheduleSlots: slotsRes.rows,
    automationRules: rulesRes.rows
  };

  res.setHeader("Content-Type", "application/json");
  res.setHeader("Content-Disposition", `attachment; filename="relay-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.send(JSON.stringify(backup, null, 2));
});

// Backup restore (settings, folders, templates, slots — never touches social_accounts/tokens)
settingsRouter.post("/restore", async (req, res) => {
  const payload = req.body as {
    settings?: Partial<AppSettingsDTO>;
    folders?: Array<{ name: string; description?: string | null; color?: string }>;
    templates?: Array<{ name: string; kind?: string; platform?: string | null; body: string; hashtags?: string[] }>;
    scheduleSlots?: Array<{ label?: string | null; day_of_week?: number | null; time_of_day: string; timezone?: string; platforms?: string[]; enabled?: boolean }>;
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
    skippedInvalidSlots: 0,
    skippedAutomationRules: Array.isArray((payload as { automationRules?: unknown[] }).automationRules)
      ? (payload as { automationRules: unknown[] }).automationRules.length
      : 0
  };

  await withTransaction(async (client) => {
    if (payload.settings && typeof payload.settings === "object" && !Array.isArray(payload.settings)) {
      const parsedSettings = patchSchema.safeParse(payload.settings);
      const safeSettings = parsedSettings.success ? parsedSettings.data : {};
      const merged = { ...DEFAULT_SETTINGS, ...safeSettings };
      if (!isValidTimeZone(merged.timezone)) {
        merged.timezone = DEFAULT_SETTINGS.timezone;
      }
      await client.query(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES ('general', $1::jsonb, NOW())
         ON CONFLICT (key) DO UPDATE SET value_json = EXCLUDED.value_json, updated_at = NOW()`,
        [JSON.stringify(merged)]
      );
      restored.settings = parsedSettings.success;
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
        continue;
      }
      const tz = s.timezone || "UTC";
      if (!isValidTimeZone(tz)) {
        restored.skippedInvalidSlots++;
        continue;
      }
      const ins = await client.query(
        `INSERT INTO schedule_slots (label, day_of_week, time_of_day, timezone, platforms, enabled)
         SELECT $1, $2, $3, $4, $5::text[], $6
         WHERE NOT EXISTS (
           SELECT 1 FROM schedule_slots
           WHERE day_of_week IS NOT DISTINCT FROM $2 AND time_of_day = $3 AND timezone = $4
         )`,
        [s.label ?? null, s.day_of_week ?? null, s.time_of_day, tz, s.platforms ?? ["youtube", "instagram", "facebook", "tiktok"], s.enabled !== false]
      );
      if (ins.rowCount) restored.scheduleSlots += ins.rowCount;
    }
  });

  const note =
    restored.skippedAutomationRules > 0
      ? `Restored backup. ${restored.skippedAutomationRules} automation rule(s) were skipped because account IDs are not portable across instances — recreate them in Automation.`
      : undefined;

  res.json({ ok: true, restored, note });
});
