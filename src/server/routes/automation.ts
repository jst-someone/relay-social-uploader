import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { runAutomationTick } from "../automation.js";
import { query } from "../db.js";
import type { AutomationRuleDTO } from "../../shared/types.js";

export const automationRouter = Router();
automationRouter.use(requireAuth);

function toDto(r: {
  id: string;
  name: string;
  folder_id: string;
  folder_name?: string | null;
  account_ids: string[];
  template_id: string | null;
  use_ai: boolean;
  allow_unreviewed_ai: boolean;
  default_ai_generated: boolean;
  slot_ids: string[];
  paused: boolean;
  last_run_at: Date | null;
  created_at: Date;
  updated_at: Date;
}): AutomationRuleDTO {
  return {
    id: r.id,
    name: r.name,
    folderId: r.folder_id,
    folderName: r.folder_name ?? null,
    accountIds: r.account_ids ?? [],
    templateId: r.template_id,
    useAi: r.use_ai,
    allowUnreviewedAi: r.allow_unreviewed_ai,
    defaultAiGenerated: r.default_ai_generated,
    slotIds: r.slot_ids ?? [],
    paused: r.paused,
    lastRunAt: r.last_run_at ? r.last_run_at.toISOString() : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString()
  };
}

automationRouter.get("/", async (_req, res) => {
  const [rulesRes, settingsRes] = await Promise.all([
    query<{
      id: string;
      name: string;
      folder_id: string;
      folder_name: string | null;
      account_ids: string[];
      template_id: string | null;
      use_ai: boolean;
      allow_unreviewed_ai: boolean;
      default_ai_generated: boolean;
      slot_ids: string[];
      paused: boolean;
      last_run_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT ar.*, f.name AS folder_name
       FROM automation_rules ar
       LEFT JOIN folders f ON f.id = ar.folder_id
       ORDER BY ar.created_at DESC`
    ),
    query<{ value_json: { automationGlobalPaused?: boolean } }>(
      `SELECT value_json FROM app_settings WHERE key = 'general'`
    )
  ]);

  res.json({
    globalPaused: Boolean(settingsRes.rows[0]?.value_json?.automationGlobalPaused),
    rules: rulesRes.rows.map(toDto)
  });
});

const ruleSchema = z.object({
  name: z.string().min(1).max(120),
  folderId: z.string().uuid(),
  accountIds: z.array(z.string().uuid()).min(1),
  templateId: z.string().uuid().nullable().optional(),
  useAi: z.boolean().default(false),
  allowUnreviewedAi: z.boolean().default(false),
  defaultAiGenerated: z.boolean().default(false),
  slotIds: z.array(z.string().uuid()).default([]),
  paused: z.boolean().default(false)
});

async function validateRuleReferences(input: {
  folderId?: string;
  accountIds?: string[];
  templateId?: string | null;
  slotIds?: string[];
}): Promise<string | null> {
  if (input.folderId) {
    const f = await query(`SELECT 1 FROM folders WHERE id = $1`, [input.folderId]);
    if (!f.rowCount) return "Selected library folder does not exist.";
  }
  if (input.accountIds && input.accountIds.length > 0) {
    const uniqueIds = Array.from(new Set(input.accountIds));
    const accRes = await query<{
      id: string;
      status: string;
      name: string;
      platform: string;
      expires_at: Date | null;
    }>(
      `SELECT id, status, name, platform, expires_at FROM social_accounts WHERE id = ANY($1::uuid[])`,
      [uniqueIds]
    );
    if (accRes.rows.length !== uniqueIds.length) {
      return "One or more selected social accounts do not exist.";
    }
    const needsRecon = accRes.rows.find(
      (a) =>
        a.status !== "connected" ||
        ((a.platform === "facebook" || a.platform === "instagram") &&
          a.expires_at !== null &&
          a.expires_at.getTime() <= Date.now())
    );
    if (needsRecon) {
      return `Account "${needsRecon.name}" needs reconnection before it can be used in automation.`;
    }
  }
  if (input.templateId) {
    const t = await query(`SELECT 1 FROM templates WHERE id = $1`, [input.templateId]);
    if (!t.rowCount) return "Selected template does not exist.";
  }
  if (input.slotIds && input.slotIds.length > 0) {
    const uniqueSlots = Array.from(new Set(input.slotIds));
    const s = await query(`SELECT id FROM schedule_slots WHERE id = ANY($1::uuid[])`, [uniqueSlots]);
    if (s.rows.length !== uniqueSlots.length) {
      return "One or more selected schedule slots do not exist.";
    }
  }
  return null;
}

automationRouter.post("/", async (req, res) => {
  const parsed = ruleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide rule name, library folder, and at least one account." });
    return;
  }
  const d = parsed.data;
  const refErr = await validateRuleReferences(d);
  if (refErr) {
    res.status(400).json({ error: refErr });
    return;
  }
  const ins = await query<{
    id: string;
    name: string;
    folder_id: string;
    account_ids: string[];
    template_id: string | null;
    use_ai: boolean;
    allow_unreviewed_ai: boolean;
    default_ai_generated: boolean;
    slot_ids: string[];
    paused: boolean;
    last_run_at: Date | null;
    created_at: Date;
    updated_at: Date;
  }>(
    `INSERT INTO automation_rules (
       name, folder_id, account_ids, template_id, use_ai,
       allow_unreviewed_ai, default_ai_generated, slot_ids, paused
     ) VALUES ($1,$2,$3::uuid[],$4,$5,$6,$7,$8::uuid[],$9)
     RETURNING *`,
    [
      d.name,
      d.folderId,
      Array.from(new Set(d.accountIds)),
      d.templateId ?? null,
      d.useAi,
      d.allowUnreviewedAi,
      d.defaultAiGenerated,
      Array.from(new Set(d.slotIds)),
      d.paused
    ]
  );
  res.status(201).json({ rule: toDto(ins.rows[0]) });
});

const patchRuleSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  folderId: z.string().uuid().optional(),
  accountIds: z.array(z.string().uuid()).min(1).optional(),
  templateId: z.string().uuid().nullable().optional(),
  useAi: z.boolean().optional(),
  allowUnreviewedAi: z.boolean().optional(),
  defaultAiGenerated: z.boolean().optional(),
  slotIds: z.array(z.string().uuid()).optional(),
  paused: z.boolean().optional()
});

automationRouter.patch("/:id", async (req, res) => {
  const id = String(req.params.id);
  const parsed = patchRuleSchema.safeParse(req.body ?? {});
  if (!parsed.success || Object.keys(parsed.data).length === 0) {
    res.status(400).json({ error: "Provide at least one valid field to update." });
    return;
  }
  const d = parsed.data;
  const refErr = await validateRuleReferences(d);
  if (refErr) {
    res.status(400).json({ error: refErr });
    return;
  }

  const sets: string[] = ["updated_at = NOW()"];
  const vals: unknown[] = [id];
  let idx = 2;
  if (d.name !== undefined) {
    sets.push(`name = $${idx++}`);
    vals.push(d.name);
  }
  if (d.folderId !== undefined) {
    sets.push(`folder_id = $${idx++}`);
    vals.push(d.folderId);
  }
  if (d.accountIds !== undefined) {
    sets.push(`account_ids = $${idx++}::uuid[]`);
    vals.push(Array.from(new Set(d.accountIds)));
  }
  if (d.templateId !== undefined) {
    sets.push(`template_id = $${idx++}`);
    vals.push(d.templateId);
  }
  if (d.useAi !== undefined) {
    sets.push(`use_ai = $${idx++}`);
    vals.push(d.useAi);
  }
  if (d.allowUnreviewedAi !== undefined) {
    sets.push(`allow_unreviewed_ai = $${idx++}`);
    vals.push(d.allowUnreviewedAi);
  }
  if (d.defaultAiGenerated !== undefined) {
    sets.push(`default_ai_generated = $${idx++}`);
    vals.push(d.defaultAiGenerated);
  }
  if (d.slotIds !== undefined) {
    sets.push(`slot_ids = $${idx++}::uuid[]`);
    vals.push(Array.from(new Set(d.slotIds)));
  }
  if (d.paused !== undefined) {
    sets.push(`paused = $${idx++}`);
    vals.push(d.paused);
  }

  const updated = await query(
    `UPDATE automation_rules SET ${sets.join(", ")} WHERE id = $1 RETURNING id`,
    vals
  );
  if (!updated.rowCount) {
    res.status(404).json({ error: "Automation rule not found." });
    return;
  }
  res.json({ ok: true });
});

automationRouter.delete("/:id", async (req, res) => {
  await query(`DELETE FROM automation_rules WHERE id = $1`, [String(req.params.id)]);
  res.json({ ok: true });
});

automationRouter.post("/global-pause", async (req, res) => {
  const paused = Boolean(req.body?.paused);
  await query(
    `UPDATE app_settings
     SET value_json = jsonb_set(value_json, '{automationGlobalPaused}', $1::jsonb),
         updated_at = NOW()
     WHERE key = 'general'`,
    [JSON.stringify(paused)]
  );
  res.json({ ok: true, globalPaused: paused });
});

automationRouter.post("/run-now", async (_req, res) => {
  const queued = await runAutomationTick();
  res.json({ ok: true, queued });
});
