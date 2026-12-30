import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeft,
  RefreshCw,
  ExternalLink,
  Copy,
  Check,
  AlertTriangle,
  Download,
  ShieldAlert,
  RotateCcw,
  Radio,
  Sparkles,
  CheckCircle2,
  HardDrive,
  Film,
  UploadCloud,
  Pencil,
  Send,
  Pause,
  Play,
  Trash2,
  CalendarClock
} from "lucide-react";
import type { PlatformPostDTO, VideoDTO } from "../../shared/types";
import {
  formatAccountDisplay,
  formatBytes,
  formatDuration,
  formatProviderFailureReason,
  PLATFORM_LABELS,
  TIKTOK_DRAFT_CHECKLIST
} from "../../shared/validation";
import { formatUtcToDatetimeLocalInTz, parseDatetimeLocalInTzToUtcMs } from "../../shared/timezone";
import { api } from "../api";
import { PlatformIcon } from "../components/Icons";
import { StatusBadge } from "../components/StatusBadge";
import { useToast } from "../components/Toast";

function isActiveStatus(s: PlatformPostDTO["status"]): boolean {
  return s === "queued" || s === "uploading" || s === "processing";
}

export function VideoStatusPage({
  videoId,
  displayTimezone,
  initialWarnings,
  onDismissWarnings,
  onReuseVideo,
  onBack
}: {
  videoId: string;
  displayTimezone?: string;
  initialWarnings?: string[];
  onDismissWarnings?: () => void;
  onReuseVideo?: (videoId: string) => void;
  onBack: () => void;
}) {
  const { notify } = useToast();
  const localTz = displayTimezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const [video, setVideo] = useState<VideoDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [warningsDismissed, setWarningsDismissed] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [editingPostId, setEditingPostId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editCaption, setEditCaption] = useState("");
  const [editScheduleVal, setEditScheduleVal] = useState("");
  const [editBusy, setEditBusy] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [checkedItems, setCheckedItems] = useState<Record<string, boolean>>({});
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await api.getVideo(videoId);
      setVideo(res.video);
      setLastUpdated(new Date());
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to load video status.", "error");
    } finally {
      setLoading(false);
    }
  }, [videoId, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const hasActiveJobs = video?.posts.some((p) => isActiveStatus(p.status)) ?? false;

  // Poll GET /api/videos/:id every 5s while any platform job is active (also keeps Render free awake)
  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = setInterval(() => {
      void load();
    }, 5000);
    return () => clearInterval(timer);
  }, [hasActiveJobs, load]);

  const handleRetry = async (post: PlatformPostDTO, fresh = false) => {
    if (
      fresh &&
      !confirm(
        `Start a completely fresh upload for ${PLATFORM_LABELS[post.platform]}? Only do this if the previous upload did NOT publish.`
      )
    ) {
      return;
    }
    setRetryingId(post.id);
    try {
      await api.retryPost(post.id, fresh);
      notify(
        fresh
          ? `Queued fresh ${PLATFORM_LABELS[post.platform]} upload.`
          : `Queued ${PLATFORM_LABELS[post.platform]} retry.`,
        "info"
      );
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Retry failed.", "error");
    } finally {
      setRetryingId(null);
    }
  };

  const handleResolve = async (post: PlatformPostDTO, status: "published" | "failed") => {
    const label = status === "published" ? "Mark this post as already published?" : "Mark this post as failed so you can retry?";
    if (!confirm(label)) return;
    try {
      await api.resolvePost(post.id, status);
      notify(`Marked ${PLATFORM_LABELS[post.platform]} as ${status}.`, "success");
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Update failed.", "error");
    }
  };

  const copyCaption = async (post: PlatformPostDTO) => {
    const text = String(post.metadata.caption ?? "");
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(post.id);
      notify("Caption copied to clipboard.", "success");
      setTimeout(() => setCopiedId((curr) => (curr === post.id ? null : curr)), 2000);
    } catch {
      notify("Could not copy automatically. Select the text below manually.", "error");
    }
  };

  const openPostEditor = (post: PlatformPostDTO) => {
    if (editingPostId === post.id) {
      setEditingPostId(null);
      return;
    }
    const meta = post.metadata ?? {};
    setEditTitle(String(meta.title ?? ""));
    setEditCaption(
      post.platform === "youtube" || post.platform === "facebook"
        ? String(meta.description ?? "")
        : String(meta.caption ?? "")
    );
    const iso = post.scheduledFor;
    setEditScheduleVal(iso ? formatUtcToDatetimeLocalInTz(iso, localTz) : "");
    setEditingPostId(post.id);
  };

  const handleSavePostEdit = async (post: PlatformPostDTO) => {
    const baseMeta = { ...(post.metadata ?? {}) };
    if (post.platform === "youtube") {
      baseMeta.title = editTitle.trim();
      baseMeta.description = editCaption;
    } else if (post.platform === "facebook") {
      baseMeta.title = editTitle.trim() || undefined;
      baseMeta.description = editCaption;
    } else {
      baseMeta.caption = editCaption;
    }

    let nextScheduledFor: string | undefined;
    if (editScheduleVal.trim()) {
      const parsedMs = parseDatetimeLocalInTzToUtcMs(editScheduleVal, localTz);
      if (Number.isNaN(parsedMs) || parsedMs <= Date.now() + 60_000) {
        notify("Scheduled time must be at least 1 minute in the future.", "error");
        return;
      }
      const origIso = post.scheduledFor;
      const origLocal = origIso ? formatUtcToDatetimeLocalInTz(origIso, localTz) : "";
      if (editScheduleVal !== origLocal) {
        nextScheduledFor = new Date(parsedMs).toISOString();
      }
    }

    setEditBusy(true);
    try {
      await api.updateCalendarPost(post.id, {
        metadata: baseMeta,
        ...(nextScheduledFor ? { scheduledFor: nextScheduledFor } : {})
      });
      notify(nextScheduledFor ? "Post updated and rescheduled." : "Post changes saved.", "success");
      setEditingPostId(null);
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Failed to save post changes.", "error");
    } finally {
      setEditBusy(false);
    }
  };

  const handleScheduleAction = async (fn: () => Promise<unknown>, successMsg: string) => {
    setEditBusy(true);
    try {
      await fn();
      notify(successMsg, "success");
      setEditingPostId(null);
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Action failed.", "error");
    } finally {
      setEditBusy(false);
    }
  };

  if (loading && !video) {
    return <div className="mx-auto max-w-4xl studio-card p-12 text-center text-sm text-ink-muted">Loading status...</div>;
  }

  if (!video) {
    return (
      <div className="mx-auto max-w-4xl studio-card p-12 text-center space-y-4">
        <p className="text-sm text-ink">Video not found.</p>
        <button type="button" onClick={onBack} className="studio-btn-secondary text-xs">
          Back to History
        </button>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button type="button" onClick={onBack} className="studio-btn-ghost -ml-2 text-xs">
          <ArrowLeft className="h-4 w-4" />
          Back to History
        </button>
        <div className="flex items-center gap-3 text-xs text-ink-muted">
          {hasActiveJobs && (
            <span className="inline-flex items-center gap-1.5 text-emerald-500">
              <Radio className="h-3.5 w-3.5 animate-pulse" />
              Polling every 5s
            </span>
          )}
          {lastUpdated && <span className="font-mono">{lastUpdated.toLocaleTimeString()}</span>}
          <button type="button" onClick={load} className="studio-btn-secondary py-1.5 px-2.5 text-xs">
            <RefreshCw className="h-3.5 w-3.5" />
            Refresh
          </button>
        </div>
      </div>

      {initialWarnings && initialWarnings.length > 0 && !warningsDismissed && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-300 space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold text-amber-400">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Publish warnings ({initialWarnings.length})</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setWarningsDismissed(true);
                onDismissWarnings?.();
              }}
              className="text-amber-300 hover:text-amber-200 text-[11px] font-medium shrink-0"
            >
              Dismiss
            </button>
          </div>
          <ul className="list-disc pl-5 space-y-1">
            {initialWarnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {hasActiveJobs && (
        <div className="flex items-start gap-3 rounded-xl border border-amber-500/25 bg-amber-500/10 px-4 py-3 text-xs text-amber-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <p className="leading-relaxed">
            <strong>Keep this page open while publishing.</strong> On Render free tier, 5-second status polling keeps
            the service awake until all platform jobs complete. Progress is saved in Postgres after every chunk/step.
          </p>
        </div>
      )}

      {/* Video Summary Header */}
      <div className="studio-card p-5 flex flex-col sm:flex-row gap-4 items-start sm:items-center">
        <div className="h-24 w-16 shrink-0 overflow-hidden rounded-lg border border-border bg-surface-muted flex items-center justify-center">
          {video.coverUrl ? (
            <img src={video.coverUrl} alt="" className="h-full w-full object-cover" />
          ) : (
            <Film className="h-6 w-6 text-ink-muted" />
          )}
        </div>
        <div className="flex-1 min-w-0 space-y-1.5 w-full">
          <h1 className="text-lg sm:text-xl font-semibold tracking-tight text-ink break-words">
            {video.title || video.originalFilename}
          </h1>
          <div className="flex flex-wrap gap-x-3 sm:gap-x-4 gap-y-1 font-mono text-xs text-ink-secondary">
            <span>{formatBytes(video.sizeBytes)}</span>
            <span>{formatDuration(video.durationSec)}</span>
            {video.width && video.height && (
              <span>
                {video.width}×{video.height}
              </span>
            )}
            {video.videoCodec && <span>{video.videoCodec.toUpperCase()}</span>}
            {video.audioCodec && <span>{video.audioCodec.toUpperCase()}</span>}
          </div>
          <div className="flex items-start gap-2 text-[11px] text-ink-muted">
            <HardDrive className="h-3 w-3 shrink-0 mt-0.5" />
            <span>
              {video.r2DeletedAt
                ? `B2 media cleaned up on ${new Date(video.r2DeletedAt).toLocaleDateString()}`
                : video.cleanupEligibleAt
                ? `All posts done — B2 media auto-deletes after ${new Date(video.cleanupEligibleAt).toLocaleDateString()}`
                : "B2 media retained until all posts finish successfully"}
            </span>
          </div>
        </div>
        <div className="flex flex-col sm:flex-row gap-2 shrink-0 w-full sm:w-auto">
          {onReuseVideo && video.uploadStatus === "uploaded" && !video.r2DeletedAt && (
            <button
              type="button"
              onClick={() => onReuseVideo(video.id)}
              className="studio-btn-primary text-xs w-full sm:w-auto"
            >
              <UploadCloud className="h-3.5 w-3.5" />
              Load in upload
            </button>
          )}
          {video.downloadUrl && (
            <a href={video.downloadUrl} className="studio-btn-secondary text-xs w-full sm:w-auto">
              <Download className="h-3.5 w-3.5" />
              Download video
            </a>
          )}
        </div>
      </div>

      {/* Per-Platform Cards */}
      <div className="space-y-4">
        {video.posts.map((post) => {
          const uploadPct =
            video.sizeBytes > 0 ? Math.min(100, Math.round((post.uploadOffset / video.sizeBytes) * 100)) : 0;
          const isTikTokDraft =
            post.platform === "tiktok" && (post.metadata.mode === "draft" || post.status === "draft_sent");
          const captionText = String(post.metadata.caption ?? post.metadata.description ?? "");
          const accountDisp = formatAccountDisplay({
            platform: post.platform,
            name: post.accountName,
            username: post.accountUsername
          });

          return (
            <div key={post.id} className="studio-card p-5 space-y-4 min-w-0 overflow-hidden">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-border bg-surface-elevated">
                    <PlatformIcon platform={post.platform} className="h-5 w-5" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold text-ink break-words">
                      <span>{accountDisp.primary}</span>
                      <span className="ml-2 text-xs font-normal text-ink-muted">
                        {PLATFORM_LABELS[post.platform]}
                        {accountDisp.secondary ? ` · ${accountDisp.secondary}` : ""}
                      </span>
                    </h2>
                    <p className="font-mono text-[11px] text-ink-muted">
                      Attempts: {post.attempts}
                    </p>
                    {(post.containerId || post.remoteId) && (
                      <details className="text-[10px] text-ink-muted mt-0.5">
                        <summary className="cursor-pointer hover:text-ink-secondary select-none">
                          Technical IDs
                        </summary>
                        <p className="font-mono break-all pt-0.5">
                          {post.containerId ? `container: ${post.containerId}` : ""}
                          {post.containerId && post.remoteId ? " · " : ""}
                          {post.remoteId ? `remote: ${post.remoteId}` : ""}
                        </p>
                      </details>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge status={post.status} />
                  {(post.status === "scheduled" || post.status === "paused" || post.status === "queued") && (
                    <button
                      type="button"
                      disabled={editBusy}
                      onClick={() => openPostEditor(post)}
                      className="studio-btn-secondary py-1.5 px-2.5 text-xs"
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      {editingPostId === post.id ? "Close" : "Edit"}
                    </button>
                  )}
                  {post.publishedUrl && (
                    <a
                      href={post.publishedUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="studio-btn-secondary py-1.5 px-2.5 text-xs"
                    >
                      View post
                      <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[10px] text-ink-muted">
                <span>Post ID: {post.id}</span>
                {post.remoteId && <span>Platform ID: {post.remoteId}</span>}
              </div>

              {(post.status === "scheduled" || post.status === "paused" || post.status === "queued") &&
                editingPostId === post.id && (
                  <div className="rounded-xl border border-border bg-surface-elevated p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-ink inline-flex items-center gap-1.5">
                        <CalendarClock className="h-3.5 w-3.5 text-ink-secondary" />
                        Edit scheduled post ({localTz})
                      </p>
                    </div>
                    {(post.platform === "youtube" || post.platform === "facebook") && (
                      <input
                        type="text"
                        disabled={editBusy}
                        value={editTitle}
                        maxLength={post.platform === "youtube" ? 100 : 120}
                        onChange={(e) => setEditTitle(e.target.value)}
                        placeholder="Title"
                        aria-label="Post title"
                        className="studio-input text-xs"
                      />
                    )}
                    <textarea
                      rows={3}
                      disabled={editBusy}
                      value={editCaption}
                      onChange={(e) => setEditCaption(e.target.value)}
                      placeholder={
                        post.platform === "youtube" || post.platform === "facebook" ? "Description" : "Caption"
                      }
                      aria-label={
                        post.platform === "youtube" || post.platform === "facebook" ? "Post description" : "Post caption"
                      }
                      className="studio-input text-xs resize-y"
                    />
                    <div className="space-y-1">
                      <label className="studio-label">
                        {post.status === "paused" ? "Schedule time" : "Reschedule time"} ({localTz})
                      </label>
                      <input
                        type="datetime-local"
                        disabled={editBusy}
                        value={editScheduleVal}
                        onChange={(e) => setEditScheduleVal(e.target.value)}
                        className="studio-input font-mono text-xs"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={editBusy}
                        onClick={() => void handleSavePostEdit(post)}
                        className="studio-btn-primary py-1.5 px-3 text-xs"
                      >
                        {editBusy ? "Saving..." : "Save changes"}
                      </button>
                      {(post.status === "scheduled" || post.status === "paused") && (
                        <button
                          type="button"
                          disabled={editBusy}
                          onClick={() => {
                            if (
                              !confirm(
                                "Publish this scheduled post immediately instead of waiting for its scheduled time?"
                              )
                            ) {
                              return;
                            }
                            void handleScheduleAction(
                              () => api.publishNow(post.id),
                              "Moved post to immediate publish queue."
                            );
                          }}
                          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-amber-500/40 bg-amber-500/15 px-3 py-1.5 text-xs font-medium text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
                        >
                          <Send className="h-3.5 w-3.5" />
                          Post now
                        </button>
                      )}
                      {(post.status === "scheduled" || post.status === "queued") && (
                        <button
                          type="button"
                          disabled={editBusy}
                          onClick={() =>
                            void handleScheduleAction(() => api.pausePost(post.id), "Post paused.")
                          }
                          className="studio-btn-secondary py-1.5 px-3 text-xs"
                        >
                          <Pause className="h-3.5 w-3.5" />
                          Pause
                        </button>
                      )}
                      {post.status === "paused" && (
                        <button
                          type="button"
                          disabled={editBusy}
                          onClick={() =>
                            void handleScheduleAction(() => api.resumePost(post.id), "Post resumed.")
                          }
                          className="studio-btn-secondary py-1.5 px-3 text-xs"
                        >
                          <Play className="h-3.5 w-3.5" />
                          Resume
                        </button>
                      )}
                      {(post.status === "paused" || post.status === "scheduled" || post.status === "queued") && (
                        <button
                          type="button"
                          disabled={editBusy}
                          onClick={() => {
                            if (
                              !confirm(
                                post.status === "paused"
                                  ? "Delete this saved draft?"
                                  : "Delete this scheduled post? The video will stay in your Media Library."
                              )
                            ) {
                              return;
                            }
                            void handleScheduleAction(
                              () => api.deleteDraft(post.id),
                              post.status === "paused" ? "Draft deleted." : "Scheduled post deleted."
                            );
                          }}
                          className="studio-btn-ghost py-1.5 px-3 text-xs text-rose-500 hover:bg-rose-500/10 ml-auto"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          {post.status === "paused" ? "Delete draft" : "Delete scheduled post"}
                        </button>
                      )}
                    </div>
                  </div>
                )}

              {/* Resumable upload byte progress */}
              {(post.status === "uploading" || (post.uploadOffset > 0 && post.status === "queued")) && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-ink-secondary">
                      Resumable upload offset
                      {post.hasUploadSession ? " (checkpoint saved)" : ""}
                    </span>
                    <span className="font-mono text-ink">
                      {formatBytes(post.uploadOffset)} / {formatBytes(video.sizeBytes)} ({uploadPct}%)
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-surface-muted">
                    <div
                      className="h-full rounded-full bg-accent transition-all duration-500"
                      style={{ width: `${uploadPct}%` }}
                    />
                  </div>
                </div>
              )}

              {/* Readback details (especially YouTube actual privacy & AI label) */}
              {(post.actualPrivacy || post.actualProcessingStatus || post.aiLabelVerified !== null) && (
                <div className="flex flex-wrap gap-2">
                  {post.actualPrivacy && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-elevated px-2.5 py-1 text-xs text-ink-secondary">
                      Actual privacy: <strong className="text-ink font-mono">{post.actualPrivacy}</strong>
                    </span>
                  )}
                  {post.actualProcessingStatus && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-elevated px-2.5 py-1 text-xs text-ink-secondary">
                      Platform state: <strong className="text-ink font-mono">{post.actualProcessingStatus}</strong>
                    </span>
                  )}
                  {post.aiLabelVerified !== null && (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-elevated px-2.5 py-1 text-xs text-ink-secondary">
                      <Sparkles className="h-3 w-3" />
                      AI flag verified: <strong className="text-ink">{post.aiLabelVerified ? "ON" : "OFF"}</strong>
                    </span>
                  )}
                </div>
              )}

              {/* Unverified YouTube privacy warning */}
              {post.platform === "youtube" &&
                post.actualPrivacy === "private" &&
                post.metadata.privacyStatus === "public" && (
                  <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
                    You requested <strong>public</strong>, but YouTube returned <strong>private</strong>. This happens
                    until Google audits/verifies the API project for public uploads.
                  </div>
                )}

              {/* Friendly Error Summary + collapsible raw details */}
              {(post.errorCode || post.errorMessage) && (() => {
                const friendly = formatProviderFailureReason(post.errorCode, post.errorMessage, post.status);
                return (
                  <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 p-3 space-y-2">
                    <div className="space-y-1 min-w-0">
                      <p className="inline-flex items-start gap-1.5 text-xs font-semibold text-rose-400">
                        <ShieldAlert className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                        <span>{friendly.summary}</span>
                      </p>
                      <details className="text-xs text-rose-200/85">
                        <summary className="cursor-pointer select-none text-[11px] text-rose-300/90 hover:text-rose-200">
                          Technical error details
                        </summary>
                        <p className="mt-1 break-words font-mono text-[11px]">
                          {post.errorCode ? `[${post.errorCode}] ` : ""}
                          {post.errorMessage}
                        </p>
                      </details>
                    </div>
                  </div>
                );
              })()}

              {/* Actions for failed or needs_check */}
              {(post.status === "failed" || post.status === "needs_check") && (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={retryingId === post.id}
                    onClick={() => handleRetry(post, false)}
                    className="studio-btn-primary py-1.5 px-3 text-xs"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    {retryingId === post.id ? "Retrying..." : "Retry platform"}
                  </button>
                  {post.status === "failed" &&
                    (post.containerId || post.remoteId || post.hasUploadSession) && (
                      <button
                        type="button"
                        disabled={retryingId === post.id}
                        onClick={() => handleRetry(post, true)}
                        className="studio-btn-secondary py-1.5 px-3 text-xs"
                      >
                        Retry fresh
                      </button>
                    )}
                  {post.status === "needs_check" && (
                    <>
                      <button
                        type="button"
                        onClick={() => handleResolve(post, "published")}
                        className="studio-btn-secondary py-1.5 px-3 text-xs"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                        It's live — mark published
                      </button>
                      <button
                        type="button"
                        onClick={() => handleResolve(post, "failed")}
                        className="studio-btn-ghost py-1.5 px-3 text-xs"
                      >
                        Not posted — mark failed
                      </button>
                    </>
                  )}
                </div>
              )}

              {/* TikTok Draft Finish Checklist & Copy Caption */}
              {isTikTokDraft && (
                <div className="rounded-xl border border-sky-500/20 bg-sky-500/5 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-ink">Finish this TikTok draft in the app</p>
                      <p className="text-[11px] text-ink-secondary">
                        TikTok draft mode does not accept caption, AI label, disclosure, or privacy via API.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => copyCaption(post)}
                      className="studio-btn-primary py-1.5 px-3 text-xs"
                    >
                      {copiedId === post.id ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedId === post.id ? "Copied" : "Copy caption"}
                    </button>
                  </div>

                  {captionText && (
                    <pre className="rounded-lg border border-border bg-surface px-3 py-2 text-xs text-ink whitespace-pre-wrap font-sans">
                      {captionText}
                    </pre>
                  )}

                  <ul className="space-y-1.5">
                    {TIKTOK_DRAFT_CHECKLIST.map((step, idx) => {
                      const key = `${post.id}-${idx}`;
                      const checked = Boolean(checkedItems[key]);
                      return (
                        <li key={key}>
                          <label className="flex items-start gap-2 text-xs text-ink-secondary cursor-pointer hover:text-ink">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) =>
                                setCheckedItems((prev) => ({ ...prev, [key]: e.target.checked }))
                              }
                              className="mt-0.5 rounded border-border-strong bg-surface accent-accent"
                            />
                            <span className={checked ? "line-through opacity-60" : ""}>{step}</span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
