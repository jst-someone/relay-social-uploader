import { config } from "../config.js";
import type { Platform } from "../../shared/types.js";

export type AiTask =
  | "caption"
  | "title"
  | "description"
  | "hashtags"
  | "hooks"
  | "ideas"
  | "rewrite";

export interface AiGenerateRequest {
  task: AiTask;
  platform: Platform | "all";
  topic: string;
  notes?: string;
  tone?: string;
  customPrompt?: string;
  existingText?: string;
}

export interface AiGenerateResult {
  text: string;
  hashtags: string[];
  model: string;
}

const PLATFORM_LIMITS: Record<Platform | "all", string> = {
  youtube: "Title <= 100 chars (no < or >). Description <= 4500 chars.",
  instagram: "Caption <= 2200 chars. Recommend at most 5 focused hashtags.",
  facebook: "Reel title <= 120 chars. Description concise and engaging.",
  tiktok: "Caption/title <= 2200 chars. Punchy short-form voice.",
  all: "Keep captions under 2200 chars, titles under 100 chars (no < or >), and hashtags at 5 or fewer."
};

export function buildAiPrompt(req: AiGenerateRequest): { system: string; user: string } {
  const limitNote = PLATFORM_LIMITS[req.platform];
  const system = [
    "You are an expert short-form video copywriter for a personal creator studio.",
    "Always obey platform limits strictly.",
    limitNote,
    "Return JSON only with keys: \"text\" (string) and \"hashtags\" (array of strings starting with #)."
  ].join(" ");

  const taskDesc: Record<AiTask, string> = {
    title: "Generate a single compelling video title (no quotes, no < or >).",
    description: "Write a clear, SEO-friendly video description.",
    caption: "Write an engaging short-form video caption ready to paste.",
    hashtags: "Suggest up to 5 relevant, high-signal hashtags (put empty string in text or short summary).",
    hooks: "Write 5 strong 3-second opening hook ideas as numbered lines.",
    ideas: "Write 5 follow-up short-form video ideas as numbered lines.",
    rewrite: "Rewrite the provided draft to be tighter, clearer, and stronger while keeping the meaning."
  };

  const parts = [
    `Task: ${taskDesc[req.task]}`,
    `Target platform: ${req.platform}`,
    `Topic: ${req.topic.trim()}`
  ];
  if (req.tone) parts.push(`Tone: ${req.tone.trim()}`);
  if (req.notes) parts.push(`Creator notes: ${req.notes.trim()}`);
  if (req.existingText) parts.push(`Existing draft:\n${req.existingText.trim()}`);
  if (req.customPrompt) parts.push(`Extra instructions: ${req.customPrompt.trim()}`);

  return { system, user: parts.join("\n") };
}

function extractJsonResponse(raw: string): { text: string; hashtags: string[] } {
  const trimmed = raw.trim().replace(/^```json\s*/i, "").replace(/```$/i, "").trim();
  try {
    const parsed = JSON.parse(trimmed) as { text?: unknown; hashtags?: unknown };
    return {
      text: typeof parsed.text === "string" ? parsed.text : trimmed,
      hashtags: Array.isArray(parsed.hashtags)
        ? parsed.hashtags
            .map((h) => String(h).trim())
            .filter(Boolean)
            .map((h) => (h.startsWith("#") ? h : `#${h}`))
        : []
    };
  } catch {
    const tags = trimmed.match(/#[A-Za-z0-9_]+/g) ?? [];
    return { text: trimmed, hashtags: Array.from(new Set(tags)) };
  }
}

export async function generateWithLlm(
  req: AiGenerateRequest,
  fetchFn: typeof fetch = fetch
): Promise<AiGenerateResult> {
  if (!config.llm.apiKey) {
    throw new Error("LLM_API_KEY is not configured on the server.");
  }

  const { system, user } = buildAiPrompt(req);
  const model = config.llm.model || "gpt-4o-mini";

  // Support native Gemini REST API when model starts with gemini- and no custom baseUrl is set
  if (model.startsWith("gemini-") && !config.llm.baseUrl) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(config.llm.apiKey)}`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: user }] }],
        generationConfig: { responseMimeType: "application/json" }
      })
    });
    const textBody = await res.text();
    if (!res.ok) {
      throw new Error(`LLM request failed (${res.status}): ${textBody.slice(0, 300)}`);
    }
    const data = JSON.parse(textBody) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawOut = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
    const parsed = extractJsonResponse(rawOut);
    return { ...parsed, model };
  }

  // Default: OpenAI-compatible chat completions endpoint
  const baseUrl = config.llm.baseUrl || "https://api.openai.com/v1";
  const res = await fetchFn(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.llm.apiKey}`
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ],
      response_format: { type: "json_object" }
    })
  });
  const textBody = await res.text();
  if (!res.ok) {
    throw new Error(`LLM request failed (${res.status}): ${textBody.slice(0, 300)}`);
  }
  const data = JSON.parse(textBody) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const rawOut = data.choices?.[0]?.message?.content ?? "";
  const parsed = extractJsonResponse(rawOut);
  return { ...parsed, model };
}
