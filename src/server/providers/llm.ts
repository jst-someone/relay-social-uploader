import { config } from "../config.js";
import { fetchTextWithTimeout } from "../http.js";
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

const LLM_TIMEOUT_MS = 30_000;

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
    'Return JSON only with keys: "text" (string) and "hashtags" (array of strings starting with #).'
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

function clampOutputLimits(req: AiGenerateRequest, out: { text: string; hashtags: string[] }): {
  text: string;
  hashtags: string[];
} {
  let text = out.text.trim();
  let hashtags = Array.from(new Set(out.hashtags));
  if (req.task === "title") {
    text = text.replace(/[<>]/g, "").slice(0, 100).trim();
  } else if (req.platform === "instagram" || req.platform === "tiktok") {
    text = text.slice(0, 2200).trim();
  } else if (req.platform === "youtube") {
    text = text.slice(0, 4500).trim();
  }
  if (req.platform === "instagram" || req.platform === "all") {
    hashtags = hashtags.slice(0, 5);
  }
  return { text, hashtags };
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

function parseRetryAfterMs(headerVal: string | null): number | null {
  if (!headerVal) return null;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(30_000, Math.max(500, Math.round(seconds * 1000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.min(30_000, Math.max(500, dateMs - Date.now()));
  }
  return null;
}

async function fetchLlmOnce(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch
): Promise<{ res: Response; textBody: string }> {
  const { res, text } = await fetchTextWithTimeout(url, init, LLM_TIMEOUT_MS, fetchFn);
  return { res, textBody: text };
}

async function fetchLlmWithRetry(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch
): Promise<{ res: Response; textBody: string }> {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let retryDelayMs = 800 * attempt + Math.floor(Math.random() * 400);
    try {
      const result = await fetchLlmOnce(url, init, fetchFn);
      if ((result.res.status !== 429 && result.res.status < 500) || attempt === maxAttempts) {
        return result;
      }
      const headerDelay = parseRetryAfterMs(result.res.headers?.get?.("retry-after") ?? null);
      retryDelayMs = (headerDelay ?? 800 * attempt) + Math.floor(Math.random() * 400);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      if (msg.includes("timed out") || msg.includes("abort")) {
        throw new Error(
          `LLM request timed out (${err instanceof Error ? err.message : "timeout"}). Not retried automatically because the request may already have been processed/billed — please retry manually.`
        );
      }
      const transient = msg.includes("fetch failed") || msg.includes("econnreset");
      if (!transient || attempt === maxAttempts) {
        throw err;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  return fetchLlmOnce(url, init, fetchFn);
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
  // Send API key via x-goog-api-key header instead of URL query string to avoid log leakage.
  if (model.startsWith("gemini-") && !config.llm.baseUrl) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent`;
    const { res, textBody } = await fetchLlmWithRetry(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": config.llm.apiKey
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: user }] }],
          generationConfig: { responseMimeType: "application/json" }
        })
      },
      fetchFn
    );
    if (!res.ok) {
      throw new Error(`LLM request failed (${res.status}): ${textBody.slice(0, 300)}`);
    }
    let data: {
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }>;
      promptFeedback?: { blockReason?: string };
    };
    try {
      data = JSON.parse(textBody) as typeof data;
    } catch {
      throw new Error("LLM returned malformed JSON.");
    }
    const candidate = data.candidates?.[0];
    if (data.promptFeedback?.blockReason) {
      throw new Error(`LLM request blocked (${data.promptFeedback.blockReason}).`);
    }
    if (candidate?.finishReason === "SAFETY" || candidate?.finishReason === "RECITATION") {
      throw new Error(`LLM response blocked (${candidate.finishReason}).`);
    }
    const rawOut = candidate?.content?.parts?.[0]?.text ?? "";
    if (!rawOut.trim()) {
      throw new Error("LLM returned an empty response.");
    }
    const parsed = clampOutputLimits(req, extractJsonResponse(rawOut));
    if (!parsed.text && parsed.hashtags.length === 0) {
      throw new Error("LLM returned empty content.");
    }
    return { ...parsed, model };
  }

  // Default: OpenAI-compatible chat completions endpoint
  const baseUrl = config.llm.baseUrl || "https://api.openai.com/v1";
  const { res, textBody } = await fetchLlmWithRetry(
    `${baseUrl}/chat/completions`,
    {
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
    },
    fetchFn
  );
  if (!res.ok) {
    throw new Error(`LLM request failed (${res.status}): ${textBody.slice(0, 300)}`);
  }
  let data: {
    choices?: Array<{ finish_reason?: string; message?: { content?: string; refusal?: string } }>;
  };
  try {
    data = JSON.parse(textBody) as typeof data;
  } catch {
    throw new Error("LLM returned malformed JSON.");
  }
  const choice = data.choices?.[0];
  if (choice?.message?.refusal) {
    throw new Error(`LLM refused request: ${choice.message.refusal}`);
  }
  if (choice?.finish_reason === "content_filter") {
    throw new Error("LLM response was blocked by content filter.");
  }
  const rawOut = choice?.message?.content ?? "";
  if (!rawOut.trim()) {
    throw new Error("LLM returned an empty response.");
  }
  const parsed = clampOutputLimits(req, extractJsonResponse(rawOut));
  if (!parsed.text && parsed.hashtags.length === 0) {
    throw new Error("LLM returned empty content.");
  }
  return { ...parsed, model };
}
