import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../auth.js";
import { isLlmConfigured } from "../config.js";
import { query } from "../db.js";
import { generateWithLlm } from "../providers/llm.js";
import type { Platform, TemplateDTO } from "../../shared/types.js";

export const aiRouter = Router();
aiRouter.use(requireAuth);

const generateSchema = z.object({
  task: z.enum(["caption", "title", "description", "hashtags", "hooks", "ideas", "rewrite"]),
  platform: z.enum(["all", "youtube", "instagram", "facebook", "tiktok"]).default("all"),
  topic: z.string().min(1).max(1000),
  notes: z.string().max(2000).optional(),
  tone: z.string().max(120).optional(),
  customPrompt: z.string().max(1500).optional(),
  existingText: z.string().max(5000).optional()
});

aiRouter.post("/generate", async (req, res) => {
  if (!isLlmConfigured()) {
    res.status(503).json({
      error: "AI Assistant is not configured. Set LLM_API_KEY and LLM_MODEL in your environment."
    });
    return;
  }
  const parsed = generateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide a task and topic." });
    return;
  }
  try {
    const result = await generateWithLlm(parsed.data);
    res.json(result);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : "LLM generation failed."
    });
  }
});

// Templates CRUD (caption templates & saved AI prompts)
function rowToDto(r: {
  id: string;
  name: string;
  kind: "caption" | "ai_prompt";
  platform: Platform | null;
  body: string;
  hashtags: string[];
  created_at: Date;
  updated_at: Date;
}): TemplateDTO {
  return {
    id: r.id,
    name: r.name,
    kind: r.kind,
    platform: r.platform,
    body: r.body,
    hashtags: r.hashtags ?? [],
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString()
  };
}

aiRouter.get("/templates", async (_req, res) => {
  const result = await query<{
    id: string;
    name: string;
    kind: "caption" | "ai_prompt";
    platform: Platform | null;
    body: string;
    hashtags: string[];
    created_at: Date;
    updated_at: Date;
  }>(`SELECT * FROM templates ORDER BY updated_at DESC`);
  res.json({ templates: result.rows.map(rowToDto) });
});

const templateSchema = z.object({
  name: z.string().min(1).max(120),
  kind: z.enum(["caption", "ai_prompt"]).default("caption"),
  platform: z.enum(["youtube", "instagram", "facebook", "tiktok"]).nullable().optional(),
  body: z.string().min(1).max(5000),
  hashtags: z.array(z.string()).default([])
});

aiRouter.post("/templates", async (req, res) => {
  const parsed = templateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide template name and body." });
    return;
  }
  const ins = await query<{
    id: string;
    name: string;
    kind: "caption" | "ai_prompt";
    platform: Platform | null;
    body: string;
    hashtags: string[];
    created_at: Date;
    updated_at: Date;
  }>(
    `INSERT INTO templates (name, kind, platform, body, hashtags)
     VALUES ($1, $2, $3, $4, $5::text[])
     RETURNING *`,
    [
      parsed.data.name,
      parsed.data.kind,
      parsed.data.platform ?? null,
      parsed.data.body,
      parsed.data.hashtags
    ]
  );
  res.status(201).json({ template: rowToDto(ins.rows[0]) });
});

aiRouter.delete("/templates/:id", async (req, res) => {
  await query(`DELETE FROM templates WHERE id = $1`, [String(req.params.id)]);
  res.json({ ok: true });
});
