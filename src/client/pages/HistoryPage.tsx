import { useEffect, useMemo, useRef, useState } from "react";
import {
  Search,
  Film,
  Trash2,
  ArrowUpRight,
  HardDrive,
  RefreshCw,
  CalendarClock
} from "lucide-react";
import type { PostStatus, VideoDTO } from "../../shared/types";
import {
  formatAccountCompactLabel,
  formatAccountShortChip,
  formatBytes,
  formatDuration,
  formatProviderFailureReason,
  PLATFORM_LABELS
} from "../../shared/validation";
import { api } from "../api";
import { PlatformIcon } from "../components/Icons";
import { StatusBadge } from "../components/StatusBadge";
import { useToast } from "../components/Toast";

type FilterKey = "all" | "active" | "published" | "draft_sent" | "scheduled" | "issues";

export function HistoryPage({
  onOpenVideo,
  onNewUpload
}: {
  onOpenVideo: (videoId: string) => void;
  onNewUpload: () => void;
}) {
  const { notify } = useToast();
  const [videos, setVideos] = useState<VideoDTO[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [limit, setLimit] = useState(100);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterKey>("all");
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const loadSeqRef = useRef(0);

  const load = async (targetLimit = limit) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const res = await api.listVideos(targetLimit);
      if (loadSeqRef.current !== seq) return;
      setVideos(res.videos);
      setHasMore(Boolean(res.hasMore));
    } catch (err) {
      if (loadSeqRef.current !== seq) return;
      notify(err instanceof Error ? err.message : "Failed to load history.", "error");
    } finally {
      if (loadSeqRef.current === seq) setLoading(false);
    }
  };

  useEffect(() => {
    void load(100);
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return videos.filter((v) => {
      if (q) {
        const hay = `${v.title ?? ""} ${v.originalFilename}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (filter === "all") return true;
      const statuses = v.posts.map((p) => p.status);
      if (filter === "active")
        return statuses.some((s) => s === "queued" || s === "uploading" || s === "processing");
      if (filter === "published") return statuses.includes("published");
      if (filter === "draft_sent") return statuses.includes("draft_sent");
      if (filter === "scheduled") return statuses.includes("scheduled");
      if (filter === "issues")
        return statuses.some((s) => s === "failed" || s === "needs_check");
      return true;
    });
  }, [videos, search, filter]);

  const handleDelete = async (v: VideoDTO) => {
    if (!confirm(`Delete "${v.title || v.originalFilename}" from history and remove its B2 media?`)) {
      return;
    }
    setDeletingId(v.id);
    try {
      await api.deleteVideo(v.id);
      setVideos((prev) => prev.filter((item) => item.id !== v.id));
      notify("Video deleted.", "info");
    } catch (err) {
      notify(err instanceof Error ? err.message : "Delete failed.", "error");
    } finally {
      setDeletingId(null);
    }
  };

  const cleanupSummary = (v: VideoDTO): string => {
    if (v.r2DeletedAt) return `Cleaned ${new Date(v.r2DeletedAt).toLocaleDateString()}`;
    if (v.cleanupEligibleAt) {
      return `Auto-cleans ${new Date(v.cleanupEligibleAt).toLocaleDateString()}`;
    }
    const hasRisk = v.posts.some(
      (p) =>
        p.status === "failed" ||
        p.status === "needs_check" ||
        p.status === "scheduled" ||
        p.status === "paused"
    );
    if (hasRisk) return "Kept in B2 (pending/draft/failed)";
    return "Stored in B2";
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">History</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Every uploaded video, its per-platform publish status, and Backblaze B2 storage retention.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void load()} className="studio-btn-secondary text-xs">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
          <button type="button" onClick={onNewUpload} className="studio-btn-primary text-xs">
            New upload
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="flex flex-col sm:flex-row gap-3 items-stretch sm:items-center justify-between">
        <div className="relative flex-1 sm:max-w-sm">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-muted" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search title or filename..."
            className="studio-input pl-9"
          />
        </div>
        <div className="flex flex-wrap gap-1 rounded-lg border border-border bg-surface p-1">
          {(
            [
              ["all", "All"],
              ["active", "In progress"],
              ["published", "Published"],
              ["draft_sent", "Drafts"],
              ["scheduled", "Scheduled"],
              ["issues", "Needs action"]
            ] as Array<[FilterKey, string]>
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`shrink-0 rounded-md px-2.5 py-1.5 sm:py-1 text-xs font-medium whitespace-nowrap transition-colors ${
                filter === key
                  ? "bg-accent text-accent-ink"
                  : "text-ink-secondary hover:bg-surface-muted hover:text-ink"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {loading ? (
        <div className="studio-card p-12 text-center text-sm text-ink-muted">Loading uploads...</div>
      ) : filtered.length === 0 ? (
        <div className="studio-card p-12 text-center space-y-3">
          <Film className="mx-auto h-8 w-8 text-ink-muted" />
          <p className="text-sm font-medium text-ink">
            {videos.length === 0 ? "No uploads yet" : "No videos match this filter"}
          </p>
          <p className="text-xs text-ink-muted">
            {videos.length === 0
              ? "Upload your first video to publish across YouTube, Instagram, Facebook, and TikTok."
              : "Try clearing your search or switching status tabs."}
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {filtered.map((video) => (
            <div
              key={video.id}
              className="studio-card group flex flex-col md:flex-row md:items-center gap-4 p-4 transition-colors hover:border-border-strong"
            >
              <button
                type="button"
                onClick={() => onOpenVideo(video.id)}
                className="flex items-start gap-3.5 text-left flex-1 min-w-0"
              >
                <div className="relative h-20 w-14 shrink-0 overflow-hidden rounded-lg border border-border bg-surface-muted flex items-center justify-center">
                  {video.coverUrl ? (
                    <img src={video.coverUrl} alt="" className="h-full w-full object-cover" />
                  ) : (
                    <Film className="h-5 w-5 text-ink-muted" />
                  )}
                  {video.durationSec != null && (
                    <span className="absolute bottom-1 right-1 rounded bg-black/75 px-1 font-mono text-[9px] text-white">
                      {formatDuration(video.durationSec)}
                    </span>
                  )}
                </div>

                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex items-center gap-2">
                    <h3 className="truncate text-sm font-semibold text-ink group-hover:underline">
                      {video.title || video.originalFilename}
                    </h3>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono text-[11px] text-ink-muted">
                    <span>{formatBytes(video.sizeBytes)}</span>
                    {video.width && video.height && (
                      <span>
                        {video.width}×{video.height}
                      </span>
                    )}
                    <span>{new Date(video.createdAt).toLocaleString()}</span>
                    <span className="inline-flex items-center gap-1">
                      <HardDrive className="h-3 w-3" />
                      {cleanupSummary(video)}
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {video.posts.length === 0 ? (
                      <span className="rounded-full border border-border bg-surface-muted px-2 py-0.5 text-[11px] text-ink-muted">
                        Not published yet
                      </span>
                    ) : (
                      video.posts.map((post) => {
                        const accountChip = formatAccountShortChip({
                          platform: post.platform,
                          name: post.accountName,
                          username: post.accountUsername
                        });
                        const accountLabel = formatAccountCompactLabel({
                          platform: post.platform,
                          name: post.accountName,
                          username: post.accountUsername
                        });
                        const displayPostId = post.remoteId || post.id.slice(0, 8);
                        return (
                          <div
                            key={post.id}
                            className="inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full border border-border bg-surface-elevated pl-1.5 pr-1.5 py-0.5"
                            title={
                              post.errorCode || post.errorMessage
                                ? `${PLATFORM_LABELS[post.platform]} · ${accountLabel} (${displayPostId}): ${formatProviderFailureReason(post.errorCode, post.errorMessage, post.status).summary}`
                                : `${PLATFORM_LABELS[post.platform]} · ${accountLabel} (${displayPostId})`
                            }
                          >
                            <PlatformIcon platform={post.platform} className="h-3.5 w-3.5 shrink-0" />
                            <span className="max-w-[110px] truncate text-[10px] font-medium text-ink-secondary">
                              {accountChip}
                            </span>
                            <StatusBadge status={post.status as PostStatus} compact />
                            <span className="font-mono text-[9px] text-ink-muted shrink-0" title={`Post ID: ${post.id}${post.remoteId ? ` · Remote: ${post.remoteId}` : ""}`}>
                              #{displayPostId}
                            </span>
                            {post.publishedUrl && (
                              <a
                                href={post.publishedUrl}
                                target="_blank"
                                rel="noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="text-[10px] font-medium text-accent hover:underline shrink-0"
                              >
                                View post
                              </a>
                            )}
                            {post.scheduledFor && post.status === "scheduled" && (
                              <CalendarClock className="mr-0.5 h-3 w-3 text-indigo-400 shrink-0" />
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                  {(() => {
                    const latestByAccount = new Map<string, (typeof video.posts)[number]>();
                    for (const p of video.posts) {
                      const key = p.socialAccountId || p.platform;
                      const prev = latestByAccount.get(key);
                      const pTs = Date.parse(p.publishedAt || p.createdAt || "") || 0;
                      const prevTs = prev ? Date.parse(prev.publishedAt || prev.createdAt || "") || 0 : -1;
                      if (!prev || pTs >= prevTs) latestByAccount.set(key, p);
                    }
                    const failing = Array.from(latestByAccount.values()).find(
                      (p) => (p.status === "failed" || p.status === "needs_check") && (p.errorCode || p.errorMessage || p.status === "needs_check")
                    );
                    if (!failing) return null;
                    const reason = formatProviderFailureReason(failing.errorCode, failing.errorMessage, failing.status);
                    const failingLabel = formatAccountCompactLabel({
                      platform: failing.platform,
                      name: failing.accountName,
                      username: failing.accountUsername
                    });
                    return (
                      <p className="text-[11px] text-rose-400/95 break-words">
                        {PLATFORM_LABELS[failing.platform]} · {failingLabel}: {reason.summary}
                      </p>
                    );
                  })()}
                </div>
              </button>

              <div className="flex items-center gap-2 md:self-center self-end">
                <button
                  type="button"
                  onClick={() => onOpenVideo(video.id)}
                  className="studio-btn-secondary py-1.5 px-3 text-xs"
                >
                  Details
                  <ArrowUpRight className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  disabled={deletingId === video.id}
                  onClick={() => handleDelete(video)}
                  className="studio-btn-ghost p-2 text-rose-500 hover:bg-rose-500/10"
                  title="Delete video"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          ))}
          {hasMore && limit < 500 && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  const next = Math.min(500, limit + 100);
                  setLimit(next);
                  void load(next);
                }}
                className="studio-btn-secondary text-xs"
              >
                Load more ({videos.length} shown)
              </button>
            </div>
          )}
          {hasMore && limit >= 500 && (
            <p className="text-center text-xs text-ink-muted pt-1">
              Showing the latest 500 videos.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
