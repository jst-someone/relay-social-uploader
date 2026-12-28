import { useEffect, useState } from "react";
import { Sparkles, X, Loader2, BookmarkPlus, Trash2, Check } from "lucide-react";
import type { Platform, TemplateDTO } from "../../shared/types";
import { api } from "../api";
import { useToast } from "./Toast";

type AiTask = "caption" | "title" | "description" | "hashtags" | "hooks" | "ideas" | "rewrite";

export function AiAssistantModal({
  open,
  onClose,
  llmConfigured,
  llmModel,
  defaultTopic,
  existingCaption,
  onApplyText,
  onApplyTitle,
  onApplyHashtags
}: {
  open: boolean;
  onClose: () => void;
  llmConfigured: boolean;
  llmModel: string;
  defaultTopic: string;
  existingCaption: string;
  onApplyText: (text: string) => void;
  onApplyTitle: (title: string) => void;
  onApplyHashtags: (tags: string[]) => void;
}) {
  const { notify } = useToast();
  const [task, setTask] = useState<AiTask>("caption");
  const [platform, setPlatform] = useState<Platform | "all">("all");
  const [topic, setTopic] = useState(defaultTopic);
  const [tone, setTone] = useState("concise, authentic");
  const [notes, setNotes] = useState("");
  const [generating, setGenerating] = useState(false);
  const [outputText, setOutputText] = useState("");
  const [outputTags, setOutputTags] = useState<string[]>([]);

  const [templates, setTemplates] = useState<TemplateDTO[]>([]);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [tplName, setTplName] = useState("");

  const loadTemplates = () => {
    setTemplatesError(null);
    api
      .listTemplates()
      .then((r) => {
        setTemplates(r.templates);
        setTemplatesError(null);
      })
      .catch((err) => {
        setTemplatesError(err instanceof Error ? err.message : "Could not load saved templates.");
      });
  };

  useEffect(() => {
    if (!open) return;
    setTopic(defaultTopic);
    loadTemplates();
  }, [open, defaultTopic]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !generating) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, generating, onClose]);

  if (!open) return null;

  const handleGenerate = async () => {
    if (!topic.trim()) {
      notify("Enter a topic or notes first.", "error");
      return;
    }
    setGenerating(true);
    try {
      const res = await api.aiGenerate({
        task,
        platform,
        topic: topic.trim(),
        tone,
        notes,
        existingText: task === "rewrite" ? existingCaption : undefined
      });
      setOutputText(res.text);
      setOutputTags(res.hashtags);
    } catch (err) {
      notify(err instanceof Error ? err.message : "AI generation failed.", "error");
    } finally {
      setGenerating(false);
    }
  };

  const handleSaveTemplate = async () => {
    if (!tplName.trim() || !(outputText || existingCaption).trim()) {
      notify("Enter a template name and caption text.", "error");
      return;
    }
    try {
      const res = await api.createTemplate({
        name: tplName.trim(),
        kind: "caption",
        platform: platform === "all" ? null : platform,
        body: outputText || existingCaption,
        hashtags: outputTags
      });
      setTemplates((prev) => [res.template, ...prev]);
      setTplName("");
      notify("Saved template.", "success");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to save template.", "error");
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/70 p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="AI content assistant and templates"
    >
      <div className="studio-card flex max-h-[92dvh] sm:max-h-[88vh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl rounded-b-none sm:rounded-xl">
        <div className="flex items-center justify-between border-b border-border px-4 sm:px-5 py-3.5 sm:py-4">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles className="h-4 w-4 text-ink shrink-0" />
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-ink truncate">AI content assistant & templates</h2>
              <p className="text-[11px] text-ink-muted truncate">
                {llmConfigured ? `Model: ${llmModel} (drafts only — review before posting)` : "Set LLM_API_KEY & LLM_MODEL to enable generation"}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose} className="studio-btn-ghost p-2 shrink-0" aria-label="Close AI assistant">
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-5 safe-pb">
          {/* Generation form */}
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="studio-label">Task</label>
                <select value={task} onChange={(e) => setTask(e.target.value as AiTask)} className="studio-input text-xs">
                  <option value="caption">Caption</option>
                  <option value="title">Title</option>
                  <option value="description">Description</option>
                  <option value="hashtags">Hashtags (max 5)</option>
                  <option value="hooks">Opening hooks</option>
                  <option value="ideas">Video ideas</option>
                  <option value="rewrite">Rewrite existing draft</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="studio-label">Platform limits</label>
                <select value={platform} onChange={(e) => setPlatform(e.target.value as Platform | "all")} className="studio-input text-xs">
                  <option value="all">All platforms</option>
                  <option value="youtube">YouTube</option>
                  <option value="instagram">Instagram</option>
                  <option value="facebook">Facebook Page</option>
                  <option value="tiktok">TikTok</option>
                </select>
              </div>
            </div>

            <div className="space-y-1">
              <label className="studio-label">Topic or video notes (uses your text notes, not video frames)</label>
              <input
                type="text"
                value={topic}
                onChange={(e) => setTopic(e.target.value)}
                placeholder="e.g. Color grading skin tones in DaVinci Resolve in 60s"
                className="studio-input text-xs"
              />
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <input
                type="text"
                value={tone}
                onChange={(e) => setTone(e.target.value)}
                placeholder="Tone (e.g. crisp, witty)"
                className="studio-input text-xs"
              />
              <input
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Optional extra instructions"
                className="studio-input text-xs"
              />
            </div>

            <button
              type="button"
              disabled={generating || !llmConfigured}
              onClick={handleGenerate}
              className="studio-btn-primary text-xs"
            >
              {generating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
              {generating ? "Generating..." : "Generate draft"}
            </button>
          </div>

          {outputText && (
            <div className="rounded-xl border border-border bg-surface-elevated p-4 space-y-3">
              <textarea
                rows={4}
                value={outputText}
                onChange={(e) => setOutputText(e.target.value)}
                className="studio-input text-xs"
              />
              {outputTags.length > 0 && (
                <p className="font-mono text-[11px] text-ink-secondary">{outputTags.join(" ")}</p>
              )}
              <div className="flex flex-wrap gap-2">
                {task === "title" ? (
                  <button
                    type="button"
                    onClick={() => {
                      onApplyTitle(outputText.trim());
                      notify("Applied title.", "success");
                      onClose();
                    }}
                    className="studio-btn-primary py-1.5 px-3 text-xs"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Use as title
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      onApplyText(outputText);
                      if (outputTags.length > 0) onApplyHashtags(outputTags);
                      notify("Applied draft to editor.", "success");
                      onClose();
                    }}
                    className="studio-btn-primary py-1.5 px-3 text-xs"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Apply to caption
                  </button>
                )}
                <div className="flex items-center gap-1.5 ml-auto">
                  <input
                    type="text"
                    value={tplName}
                    onChange={(e) => setTplName(e.target.value)}
                    placeholder="Save as template..."
                    className="studio-input py-1 px-2 text-xs w-40"
                  />
                  <button type="button" onClick={handleSaveTemplate} className="studio-btn-secondary py-1 px-2.5 text-xs">
                    <BookmarkPlus className="h-3.5 w-3.5" />
                    Save
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Saved Templates */}
          <div className="space-y-2 border-t border-border pt-4">
            <p className="text-xs font-semibold text-ink">Saved templates ({templates.length})</p>
            {templatesError ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                <span>Could not load templates: {templatesError}</span>
                <button type="button" onClick={loadTemplates} className="studio-btn-secondary py-1 px-2 text-[11px] shrink-0">
                  Retry
                </button>
              </div>
            ) : templates.length === 0 ? (
              <p className="text-xs text-ink-muted">No saved templates yet.</p>
            ) : (
              <div className="space-y-2">
                {templates.map((t) => (
                  <div key={t.id} className="flex items-start justify-between gap-3 rounded-lg border border-border bg-surface-elevated p-3">
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-ink">{t.name}</p>
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-ink-secondary">{t.body}</p>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => {
                          onApplyText(t.body);
                          if (t.hashtags.length > 0) onApplyHashtags(t.hashtags);
                          notify(`Applied template "${t.name}".`, "success");
                          onClose();
                        }}
                        className="studio-btn-secondary py-1 px-2 text-[11px]"
                      >
                        Use
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          await api.deleteTemplate(t.id);
                          setTemplates((prev) => prev.filter((x) => x.id !== t.id));
                        }}
                        className="studio-btn-ghost p-1 text-rose-500"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
