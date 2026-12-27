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

automationRouter.post("/", async (req, res) => {
  const parsed = ruleSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide rule name, library folder, and at least one account." });
    return;
  }
  const d = parsed.data;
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
      d.accountIds,
      d.templateId ?? null,
      d.useAi,
      d.allowUnreviewedAi,
      d.defaultAiGenerated,
      d.slotIds,
      d.paused
    ]
  );
  res.status(201).json({ rule: toDto(ins.rows[0]) });
});

automationRouter.patch("/:id", async (req, res) => {
  const id = String(req.params.id);
  const paused = typeof req.body?.paused === "boolean" ? req.body.paused : undefined;
  if (paused === undefined) {
    res.status(400).json({ error: "Provide paused boolean." });
    return;
  }
  await query(`UPDATE automation_rules SET paused = $2, updated_at = NOW() WHERE id = $1`, [
    id,
    paused
  ]);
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
