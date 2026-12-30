import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Clock,
  FileEdit,
  Pause,
  Play,
  Plus,
  Send,
  Trash2,
  X
} from "lucide-react";
import type { CalendarPostDTO, Platform, ScheduleSlotDTO } from "../../shared/types";
import { formatUtcToDatetimeLocalInTz, parseDatetimeLocalInTzToUtcMs } from "../../shared/timezone";
import {
  formatAccountCompactLabel,
  formatAccountShortChip,
  PLATFORM_LABELS
} from "../../shared/validation";
import { api } from "../api";
import { PlatformIcon } from "../components/Icons";
import { SchedulerStatusNote } from "../components/SchedulerStatusNote";
import { StatusBadge } from "../components/StatusBadge";
import { useToast } from "../components/Toast";

type ViewMode = "day" | "week" | "month";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function dateKeyInTz(d: Date, tz: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(d);
    const y = parts.find((p) => p.type === "year")?.value ?? "";
    const m = parts.find((p) => p.type === "month")?.value ?? "";
    const day = parts.find((p) => p.type === "day")?.value ?? "";
    return `${y}-${m}-${day}`;
  } catch {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }
}

function localDayKey(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function CalendarPage({
  displayTimezone,
  lastCronTickAt,
  lastCronAttemptAt,
  lastCronTickOk,
  lastCronErrors,
  onOpenVideo
}: {
  displayTimezone?: string;
  lastCronTickAt?: string | null;
  lastCronAttemptAt?: string | null;
  lastCronTickOk?: boolean | null;
  lastCronErrors?: string[];
  onOpenVideo: (videoId: string) => void;
}) {
  const { notify } = useToast();
  const [view, setView] = useState<ViewMode>("week");
  const [anchor, setAnchor] = useState<Date>(() => startOfDay(new Date()));
  const [posts, setPosts] = useState<CalendarPostDTO[]>([]);
  const [drafts, setDrafts] = useState<CalendarPostDTO[]>([]);
  const [draftsHasMore, setDraftsHasMore] = useState(false);
  const [draftsLoadError, setDraftsLoadError] = useState<string | null>(null);
  const [slots, setSlots] = useState<ScheduleSlotDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [showSlots, setShowSlots] = useState(false);
  const [showDrafts, setShowDrafts] = useState(false);

  // Selected post drawer for edit/reschedule
  const [selected, setSelected] = useState<CalendarPostDTO | null>(null);
  const [rescheduleVal, setRescheduleVal] = useState("");
  const [editTitle, setEditTitle] = useState("");
  const [editCaption, setEditCaption] = useState("");

  // New slot form
  const [slotLabel, setSlotLabel] = useState("");
  const [slotDay, setSlotDay] = useState<string>("daily");
  const [slotTime, setSlotTime] = useState("18:00");
  const localTz = displayTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

  const [actionBusy, setActionBusy] = useState(false);
  const loadSeqRef = useRef(0);
  const warnedWindowRef = useRef<string | null>(null);

  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const from = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
      from.setDate(from.getDate() - 7);
      const to = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
      to.setDate(to.getDate() + 8);
      const windowKey = `${from.toISOString().slice(0, 10)}_${to.toISOString().slice(0, 10)}`;
      const [calRes, slotRes, draftRes] = await Promise.all([
        api.listCalendarPosts(from.toISOString(), to.toISOString()),
        api.listSlots(),
        api.listDrafts().then(
          (r) => ({ ok: true as const, drafts: r.drafts, hasMore: Boolean(r.hasMore) }),
          (err) => ({
            ok: false as const,
            error: err instanceof Error ? err.message : "Failed to load drafts."
          })
        )
      ]);
      if (loadSeqRef.current !== seq) return;
      setPosts(calRes.posts);
      setSlots(slotRes.slots);
      if (draftRes.ok) {
        setDrafts(draftRes.drafts);
        setDraftsHasMore(draftRes.hasMore);
        setDraftsLoadError(null);
      } else {
        setDraftsLoadError(draftRes.error);
      }
      if (calRes.hasMore) {
        if (warnedWindowRef.current !== windowKey) {
          warnedWindowRef.current = windowKey;
          notify("Showing the first 500 posts in this window — narrow your view to inspect later entries.", "info");
        }
      } else if (warnedWindowRef.current === windowKey) {
        warnedWindowRef.current = null;
      }
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      notify(err instanceof Error ? err.message : "Failed to load calendar.", "error");
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  }, [anchor, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!selected) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !actionBusy) setSelected(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected, actionBusy]);

  const shiftAnchor = (dir: number) => {
    const next = new Date(anchor);
    if (view === "day") next.setDate(next.getDate() + dir);
    else if (view === "week") next.setDate(next.getDate() + dir * 7);
    else next.setMonth(next.getMonth() + dir);
    setAnchor(next);
  };

  const visibleDays = useMemo(() => {
    if (view === "day") return [anchor];
    if (view === "week") {
      const start = new Date(anchor);
      start.setDate(start.getDate() - start.getDay());
      return Array.from({ length: 7 }, (_, i) => {
        const d = new Date(start);
        d.setDate(start.getDate() + i);
        return d;
      });
    }
    const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
    const daysInMonth = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
    const totalCells = first.getDay() + daysInMonth > 35 ? 42 : 35;
    const start = new Date(first);
    start.setDate(first.getDate() - first.getDay());
    return Array.from({ length: totalCells }, (_, i) => {
      const d = new Date(start);
      d.setDate(start.getDate() + i);
      return d;
    });
  }, [view, anchor]);

  const postTime = (p: CalendarPostDTO) => new Date(p.scheduledFor || p.publishedAt || p.createdAt);

  const openPost = (p: CalendarPostDTO) => {
    setSelected(p);
    setRescheduleVal(
      formatUtcToDatetimeLocalInTz(p.scheduledFor || new Date(Date.now() + 3600_000).toISOString(), localTz)
    );
    const meta = p.metadata ?? {};
    setEditTitle(typeof meta.title === "string" ? meta.title : "");
    setEditCaption(
      p.platform === "youtube" || p.platform === "facebook"
        ? typeof meta.description === "string"
          ? meta.description
          : ""
        : typeof meta.caption === "string"
        ? meta.caption
        : ""
    );
  };

  const buildEditedMetadata = (p: CalendarPostDTO): Record<string, unknown> => {
    const base = { ...(p.metadata ?? {}) };
    if (p.platform === "youtube") {
      base.title = editTitle.trim();
      base.description = editCaption;
    } else if (p.platform === "facebook") {
      base.title = editTitle.trim();
      base.description = editCaption;
    } else {
      base.caption = editCaption;
    }
    return base;
  };

  const handleSaveMetadata = async () => {
    if (!selected) return;
    setActionBusy(true);
    try {
      await api.updateCalendarPost(selected.id, { metadata: buildEditedMetadata(selected) });
      notify("Post changes saved.", "success");
      setSelected(null);
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to save changes.", "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleReschedule = async () => {
    if (!selected || !rescheduleVal) return;
    const targetMs = parseDatetimeLocalInTzToUtcMs(rescheduleVal, localTz);
    if (Number.isNaN(targetMs) || targetMs <= Date.now() + 60_000) {
      notify("Pick a future date/time at least 1 minute from now.", "error");
      return;
    }
    const utcIso = new Date(targetMs).toISOString();
    setActionBusy(true);
    try {
      await api.updateCalendarPost(selected.id, {
        scheduledFor: utcIso,
        metadata: buildEditedMetadata(selected)
      });
      notify(selected.status === "paused" ? "Draft scheduled!" : "Post rescheduled.", "success");
      setSelected(null);
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to reschedule.", "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handlePublishDraftNow = async () => {
    if (!selected) return;
    setActionBusy(true);
    try {
      await api.updateCalendarPost(selected.id, { metadata: buildEditedMetadata(selected) });
      await api.publishNow(selected.id);
      notify("Moved to immediate publish queue.", "success");
      setSelected(null);
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to publish now.", "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleDeleteDraft = async (post: CalendarPostDTO) => {
    if (!confirm(`Delete draft "${post.videoTitle}" for ${PLATFORM_LABELS[post.platform]}? The video stays in your Library.`)) {
      return;
    }
    setActionBusy(true);
    try {
      await api.deleteDraft(post.id);
      notify("Draft deleted.", "success");
      if (selected?.id === post.id) setSelected(null);
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to delete draft.", "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleAction = async (fn: () => Promise<unknown>, okMsg: string) => {
    setActionBusy(true);
    try {
      await fn();
      notify(okMsg, "success");
      setSelected(null);
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Action failed.", "error");
    } finally {
      setActionBusy(false);
    }
  };

  const handleAddSlot = async () => {
    try {
      await api.createSlot({
        label: slotLabel.trim() || null,
        dayOfWeek: slotDay === "daily" ? null : Number(slotDay),
        timeOfDay: slotTime,
        timezone: localTz,
        platforms: ["youtube", "instagram", "facebook", "tiktok"] as Platform[]
      });
      setSlotLabel("");
      notify("Added recurring time slot.", "success");
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to add slot.", "error");
    }
  };

  const headerTitle =
    view === "month"
      ? anchor.toLocaleDateString(undefined, { month: "long", year: "numeric" })
      : view === "day"
      ? anchor.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric", year: "numeric" })
      : `${visibleDays[0].toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${visibleDays[6].toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Calendar</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Unified UTC scheduler shown in your timezone (<span className="font-mono">{localTz}</span>).
          </p>
          <div className="mt-1">
            <SchedulerStatusNote
              lastCronTickAt={lastCronTickAt}
              lastAttemptAt={lastCronAttemptAt}
              lastTickOk={lastCronTickOk}
              lastErrors={lastCronErrors}
            />
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setShowDrafts((d) => !d)}
            className={`${showDrafts ? "studio-btn-primary" : "studio-btn-secondary"} text-xs`}
          >
            <FileEdit className="h-3.5 w-3.5" />
            Drafts ({drafts.length})
          </button>
          <button
            type="button"
            onClick={() => setShowSlots((s) => !s)}
            className="studio-btn-secondary text-xs"
          >
            <Clock className="h-3.5 w-3.5" />
            Recurring slots ({slots.length})
          </button>
        </div>
      </div>

      {/* Saved Drafts Panel */}
      {showDrafts && (
        <div className="studio-card p-5 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-ink">Saved drafts</h2>
              <p className="text-xs text-ink-muted">
                Edit caption/title, post immediately, schedule for later, or delete drafts saved from Compose or paused posts.
              </p>
            </div>
          </div>
          {draftsLoadError ? (
            <p className="text-xs text-rose-400">
              Could not load drafts: {draftsLoadError}
            </p>
          ) : drafts.length === 0 ? (
            <p className="text-xs text-ink-muted">
              No saved drafts yet. In New upload, click &quot;Save as draft&quot; to prepare posts here before publishing.
            </p>
          ) : (
            <div className="space-y-2.5">
              {draftsHasMore && (
                <p className="text-[11px] text-amber-400">
                  Showing the 200 most recently updated drafts. Publish or delete older drafts to see more.
                </p>
              )}
              <div className="grid gap-3 sm:grid-cols-2">
              {drafts.map((d) => {
                const accountLabel = formatAccountCompactLabel({
                  platform: d.platform,
                  name: d.accountName,
                  username: d.accountUsername
                });
                const previewText =
                  d.platform === "youtube" || d.platform === "facebook"
                    ? typeof d.metadata?.description === "string"
                      ? d.metadata.description
                      : ""
                    : typeof d.metadata?.caption === "string"
                    ? d.metadata.caption
                    : "";
                return (
                  <div
                    key={d.id}
                    className="rounded-xl border border-border bg-surface-elevated p-3.5 space-y-2.5 flex flex-col justify-between"
                  >
                    <div className="space-y-1.5 min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <PlatformIcon platform={d.platform} className="h-3.5 w-3.5 shrink-0" />
                        <span className="text-xs font-semibold text-ink truncate">{accountLabel}</span>
                        <StatusBadge status={d.status} compact />
                      </div>
                      <p className="text-sm font-medium text-ink truncate">{d.videoTitle}</p>
                      {previewText && (
                        <p className="text-xs text-ink-muted line-clamp-2">{previewText}</p>
                      )}
                      {d.scheduledFor && (
                        <p className="font-mono text-[10px] text-ink-muted">
                          Tentative time: {new Date(d.scheduledFor).toLocaleString(undefined, { timeZone: localTz })}
                        </p>
                      )}
                    </div>
                    <div className="flex flex-wrap gap-1.5 pt-1 border-t border-border">
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => openPost(d)}
                        className="studio-btn-secondary py-1 px-2.5 text-[11px]"
                      >
                        <FileEdit className="h-3 w-3" />
                        Edit / Schedule
                      </button>
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() =>
                          handleAction(() => api.publishNow(d.id), "Moved draft to immediate publish queue.")
                        }
                        className="studio-btn-primary py-1 px-2.5 text-[11px]"
                      >
                        <Send className="h-3 w-3" />
                        Post now
                      </button>
                      <button
                        type="button"
                        disabled={actionBusy}
                        onClick={() => void handleDeleteDraft(d)}
                        className="studio-btn-ghost p-1 text-rose-500 hover:bg-rose-500/10 ml-auto"
                        aria-label={`Delete draft ${d.videoTitle}`}
                        title="Delete draft"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Recurring Time Slots Drawer */}
      {showSlots && (
        <div className="studio-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-ink">Recurring queue slots</h2>
              <p className="text-xs text-ink-muted">
                Auto-queue and automation rules pick the next open slot automatically.
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:flex sm:flex-wrap gap-2">
            <input
              type="text"
              value={slotLabel}
              onChange={(e) => setSlotLabel(e.target.value)}
              placeholder="Label (e.g. Evening Reel)"
              className="studio-input sm:w-48"
            />
            <div className="grid grid-cols-2 sm:flex gap-2">
              <select
                value={slotDay}
                onChange={(e) => setSlotDay(e.target.value)}
                className="studio-input sm:w-36"
              >
                <option value="daily">Every day</option>
                {WEEKDAYS.map((w, idx) => (
                  <option key={w} value={idx}>
                    {w}
                  </option>
                ))}
              </select>
              <input
                type="time"
                value={slotTime}
                onChange={(e) => setSlotTime(e.target.value)}
                className="studio-input sm:w-32 font-mono"
              />
            </div>
            <button type="button" onClick={handleAddSlot} className="studio-btn-primary text-xs w-full sm:w-auto">
              <Plus className="h-3.5 w-3.5" />
              Add slot
            </button>
          </div>

          {slots.length === 0 ? (
            <p className="text-xs text-ink-muted">No recurring slots yet. Add one above to enable auto-queueing.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {slots.map((s) => (
                <div
                  key={s.id}
                  className="inline-flex items-center gap-2 rounded-lg border border-border bg-surface-elevated px-3 py-1.5 text-xs"
                >
                  <Clock className="h-3.5 w-3.5 text-ink-muted" />
                  <span className="font-medium text-ink">
                    {s.dayOfWeek === null ? "Daily" : WEEKDAYS[s.dayOfWeek]} ·{" "}
                    <span className="font-mono">{s.timeOfDay}</span>
                  </span>
                  {s.label && <span className="text-ink-muted">({s.label})</span>}
                  <button
                    type="button"
                    onClick={() => handleAction(() => api.deleteSlot(s.id), "Removed slot.")}
                    className="text-ink-muted hover:text-rose-400"
                    aria-label="Delete slot"
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Calendar Controls */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2 min-w-0">
          <button type="button" onClick={() => shiftAnchor(-1)} className="studio-btn-secondary p-2 shrink-0" aria-label="Previous period">
            <ChevronLeft className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setAnchor(startOfDay(new Date()))}
            className="studio-btn-secondary py-1.5 px-3 text-xs shrink-0"
          >
            Today
          </button>
          <button type="button" onClick={() => shiftAnchor(1)} className="studio-btn-secondary p-2 shrink-0" aria-label="Next period">
            <ChevronRight className="h-4 w-4" />
          </button>
          <span className="ml-1 text-sm font-semibold text-ink truncate">{headerTitle}</span>
        </div>

        <div className="grid grid-cols-3 sm:flex gap-1 rounded-lg border border-border bg-surface p-1">
          {(["day", "week", "month"] as ViewMode[]).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setView(m)}
              className={`rounded-md px-3 py-1.5 sm:py-1 text-xs font-medium capitalize transition-colors ${
                view === m
                  ? "bg-accent text-accent-ink"
                  : "text-ink-secondary hover:bg-surface-muted hover:text-ink"
              }`}
            >
              {m}
            </button>
          ))}
        </div>
      </div>

      {/* Calendar Grid */}
      {loading ? (
        <div className="studio-card p-12 text-center text-sm text-ink-muted">Loading schedule...</div>
      ) : (
        <>
          {/* Compact 7-column mini month grid on phones (< sm) */}
          {view === "month" && (
            <div className="sm:hidden space-y-3">
              <div className="studio-card p-2.5">
                <div className="grid grid-cols-7 mb-1.5 text-center text-[10px] font-medium text-ink-muted">
                  {WEEKDAYS.map((w) => (
                    <span key={w}>{w.slice(0, 2)}</span>
                  ))}
                </div>
                <div className="grid grid-cols-7 gap-1">
                  {visibleDays.map((day) => {
                    const isToday = sameDay(day, new Date());
                    const isSelected = sameDay(day, anchor);
                    const isOtherMonth = day.getMonth() !== anchor.getMonth();
                    const dayKey = localDayKey(day);
                    const dayPosts = posts.filter((p) => dateKeyInTz(postTime(p), localTz) === dayKey);
                    return (
                      <button
                        key={day.toISOString()}
                        type="button"
                        onClick={() => setAnchor(day)}
                        className={`flex flex-col items-center justify-center rounded-lg py-2 text-xs transition-colors touch-manipulation ${
                          isSelected
                            ? "bg-accent text-accent-ink font-semibold"
                            : isToday
                            ? "bg-surface-muted text-ink font-semibold"
                            : "text-ink hover:bg-surface-muted"
                        } ${isOtherMonth ? "opacity-35" : ""}`}
                      >
                        <span className="font-mono leading-none">{day.getDate()}</span>
                        <span className="mt-1 flex gap-0.5 h-1.5">
                          {dayPosts.slice(0, 3).map((dp) => (
                            <span
                              key={dp.id}
                              className={`h-1.5 w-1.5 rounded-full ${
                                isSelected ? "bg-accent-ink/80" : "bg-emerald-500"
                              }`}
                            />
                          ))}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Agenda list for selected day on mobile month view */}
              <div className="studio-card p-3.5 space-y-2.5">
                <p className="text-xs font-semibold text-ink">
                  {anchor.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" })}
                </p>
                {(() => {
                  const anchorKey = localDayKey(anchor);
                  const anchorPosts = posts.filter((p) => dateKeyInTz(postTime(p), localTz) === anchorKey);
                  if (anchorPosts.length === 0) {
                    return <p className="text-xs text-ink-muted py-3">No posts scheduled on this day.</p>;
                  }
                  return anchorPosts.map((p) => {
                    const chip = formatAccountShortChip({
                      platform: p.platform,
                      name: p.accountName,
                      username: p.accountUsername
                    });
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => openPost(p)}
                        className="flex w-full items-center justify-between gap-2.5 rounded-lg border border-border bg-surface-elevated p-3 text-left"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-1.5 text-[11px] font-mono text-ink-muted min-w-0">
                            <PlatformIcon platform={p.platform} className="h-3.5 w-3.5 shrink-0" />
                            <span className="shrink-0">
                              {postTime(p).toLocaleTimeString(undefined, {
                                hour: "2-digit",
                                minute: "2-digit",
                                timeZone: localTz
                              })}
                            </span>
                            <span className="truncate font-sans font-medium text-ink-secondary">{chip}</span>
                          </div>
                          <p className="truncate text-xs font-medium text-ink">{p.videoTitle}</p>
                        </div>
                        <StatusBadge status={p.status} compact />
                      </button>
                    );
                  });
                })()}
              </div>
            </div>
          )}

          {/* Full grid for desktop/tablet and Day/Week on phones */}
          <div
            className={`${view === "month" ? "hidden sm:grid" : "grid"} gap-2 ${
              view === "day"
                ? "grid-cols-1"
                : view === "week"
                ? "grid-cols-1 sm:grid-cols-2 lg:grid-cols-7"
                : "sm:grid-cols-4 lg:grid-cols-7"
            }`}
          >
            {visibleDays.map((day) => {
              const isToday = sameDay(day, new Date());
              const isOtherMonth = view === "month" && day.getMonth() !== anchor.getMonth();
              const dayKey = localDayKey(day);
              const dayPosts = posts.filter((p) => dateKeyInTz(postTime(p), localTz) === dayKey);

              return (
                <div
                  key={day.toISOString()}
                  className={`studio-card p-2.5 flex flex-col gap-2 min-w-0 overflow-hidden ${
                    view === "month" ? "min-h-[118px]" : view === "week" ? "min-h-[100px] lg:min-h-[200px]" : "min-h-[260px]"
                  } ${isOtherMonth ? "opacity-45" : ""}`}
                >
                  <div className="flex items-center justify-between text-xs pb-1 border-b border-border">
                    <span className="text-ink-muted font-medium">{WEEKDAYS[day.getDay()]}</span>
                    <span
                      className={`font-mono px-1.5 py-0.5 rounded-md ${
                        isToday ? "bg-accent text-accent-ink font-semibold" : "text-ink"
                      }`}
                    >
                      {day.getDate()}
                    </span>
                  </div>

                  <div className="space-y-1.5 flex-1 min-w-0">
                    {dayPosts.length === 0 && view === "day" && (
                      <p className="text-xs text-ink-muted py-6 text-center">No posts scheduled for this day.</p>
                    )}
                    {dayPosts.map((p) => {
                      const chip = formatAccountShortChip({
                        platform: p.platform,
                        name: p.accountName,
                        username: p.accountUsername
                      });
                      const fullLabel = formatAccountCompactLabel({
                        platform: p.platform,
                        name: p.accountName,
                        username: p.accountUsername
                      });
                      return (
                        <button
                          key={p.id}
                          type="button"
                          onClick={() => openPost(p)}
                          title={`${PLATFORM_LABELS[p.platform]} · ${fullLabel}`}
                          className="w-full min-w-0 overflow-hidden rounded-lg border border-border bg-surface-elevated p-2 text-left transition-colors hover:border-border-strong hover:bg-surface-muted space-y-1"
                        >
                          <div className="flex items-center justify-between gap-1 flex-wrap">
                            <span className="inline-flex items-center gap-1 text-[10px] font-mono text-ink-muted shrink-0">
                              <PlatformIcon platform={p.platform} className="h-3 w-3" />
                              {postTime(p).toLocaleTimeString(undefined, {
                                hour: "2-digit",
                                minute: "2-digit",
                                timeZone: localTz
                              })}
                            </span>
                            {view === "day" && <StatusBadge status={p.status} compact />}
                          </div>
                          <p className="truncate text-[10px] font-medium text-ink-secondary">{chip}</p>
                          <p className="truncate text-[11px] font-medium text-ink">{p.videoTitle}</p>
                          {view !== "day" && (
                            <div className="max-w-full overflow-hidden">
                              <StatusBadge status={p.status} compact />
                            </div>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Selected Post Action Modal (bottom sheet on phones) */}
      {selected && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/65 p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label={`Post details: ${selected.videoTitle}`}
        >
          <div className="studio-card w-full max-w-md max-h-[90dvh] overflow-y-auto p-5 space-y-4 rounded-t-2xl rounded-b-none sm:rounded-xl safe-pb">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <PlatformIcon platform={selected.platform} className="h-4 w-4 shrink-0" />
                  <span className="text-xs font-semibold text-ink">
                    {formatAccountCompactLabel({
                      platform: selected.platform,
                      name: selected.accountName,
                      username: selected.accountUsername
                    })}
                  </span>
                  <span className="text-[11px] text-ink-muted">· {PLATFORM_LABELS[selected.platform]}</span>
                  <StatusBadge status={selected.status} compact />
                </div>
                <h3 className="mt-1 text-base font-semibold text-ink break-words">{selected.videoTitle}</h3>
              </div>
              <button type="button" disabled={actionBusy} onClick={() => setSelected(null)} className="studio-btn-ghost p-2 shrink-0" aria-label="Close">
                <X className="h-4 w-4" />
              </button>
            </div>

            {(selected.status === "scheduled" || selected.status === "paused" || selected.status === "queued") && (
              <>
                <div className="space-y-2.5 rounded-lg border border-border bg-surface-elevated p-3">
                  <p className="studio-label">Edit post details</p>
                  {(selected.platform === "youtube" || selected.platform === "facebook") && (
                    <input
                      type="text"
                      disabled={actionBusy}
                      value={editTitle}
                      maxLength={selected.platform === "youtube" ? 100 : 120}
                      onChange={(e) => setEditTitle(e.target.value)}
                      placeholder="Title"
                      aria-label="Post title"
                      className="studio-input text-xs"
                    />
                  )}
                  <textarea
                    rows={3}
                    disabled={actionBusy}
                    value={editCaption}
                    onChange={(e) => setEditCaption(e.target.value)}
                    placeholder={
                      selected.platform === "youtube" || selected.platform === "facebook"
                        ? "Description"
                        : "Caption"
                    }
                    aria-label={
                      selected.platform === "youtube" || selected.platform === "facebook"
                        ? "Post description"
                        : "Post caption"
                    }
                    className="studio-input text-xs resize-y"
                  />
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleSaveMetadata()}
                    className="studio-btn-secondary w-full text-xs"
                  >
                    Save changes
                  </button>
                </div>

                <div className="space-y-2 rounded-lg border border-border bg-surface-elevated p-3">
                  <label className="studio-label">
                    {selected.status === "paused" ? "Schedule now" : "Reschedule"} ({localTz})
                  </label>
                  <input
                    type="datetime-local"
                    disabled={actionBusy}
                    value={rescheduleVal}
                    onChange={(e) => setRescheduleVal(e.target.value)}
                    className="studio-input font-mono text-xs"
                  />
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleReschedule()}
                    className="studio-btn-secondary w-full text-xs"
                  >
                    {selected.status === "paused" ? "Schedule now" : "Save new time"}
                  </button>
                </div>
              </>
            )}

            <div className="flex flex-wrap gap-2">
              {(selected.status === "scheduled" || selected.status === "paused") && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => {
                    if (
                      !confirm(
                        "Publish this scheduled post immediately instead of waiting for its scheduled time?"
                      )
                    ) {
                      return;
                    }
                    void handlePublishDraftNow();
                  }}
                  className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50 flex-1 sm:flex-initial"
                >
                  <Send className="h-3.5 w-3.5" />
                  Post now
                </button>
              )}
              {(selected.status === "scheduled" || selected.status === "queued") && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => handleAction(() => api.pausePost(selected.id), "Post paused.")}
                  className="studio-btn-secondary text-xs flex-1 sm:flex-initial"
                >
                  <Pause className="h-3.5 w-3.5" />
                  Pause
                </button>
              )}
              {selected.status === "paused" && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => handleAction(() => api.resumePost(selected.id), "Post resumed.")}
                  className="studio-btn-secondary text-xs flex-1 sm:flex-initial"
                >
                  <Play className="h-3.5 w-3.5" />
                  Resume
                </button>
              )}
              {(selected.status === "paused" || selected.status === "scheduled" || selected.status === "queued") && (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleDeleteDraft(selected)}
                  className="studio-btn-ghost text-xs text-rose-500 hover:bg-rose-500/10"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {selected.status === "paused" ? "Delete draft" : "Delete scheduled post"}
                </button>
              )}
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => {
                  const vid = selected.videoId;
                  setSelected(null);
                  onOpenVideo(vid);
                }}
                className="studio-btn-ghost text-xs ml-auto"
              >
                Open details
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
