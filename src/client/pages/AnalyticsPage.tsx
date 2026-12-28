import { useCallback, useEffect, useState } from "react";
import { RefreshCw, BarChart3, ExternalLink, TrendingUp } from "lucide-react";
import type { AnalyticsSummaryDTO } from "../../shared/types";
import { formatAccountCompactLabel, PLATFORM_LABELS } from "../../shared/validation";
import { api } from "../api";
import { PlatformIcon } from "../components/Icons";
import { useToast } from "../components/Toast";

function fmtMetric(v: number | null): string {
  if (v === null || v === undefined) return "Not available";
  return v.toLocaleString();
}

export function AnalyticsPage({ onOpenVideo }: { onOpenVideo: (videoId: string) => void }) {
  const { notify } = useToast();
  const [period, setPeriod] = useState<"weekly" | "monthly">("weekly");
  const [data, setData] = useState<AnalyticsSummaryDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [collecting, setCollecting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getAnalyticsSummary(period);
      setData(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to load analytics.";
      setError(msg);
      notify(msg, "error");
    } finally {
      setLoading(false);
    }
  }, [period, notify]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCollect = async () => {
    setCollecting(true);
    try {
      const res = await api.collectAnalyticsNow();
      notify(`Collected ${res.saved} snapshot(s).`, "success");
      await load();
    } catch (err) {
      notify(err instanceof Error ? err.message : "Snapshot collection failed.", "error");
    } finally {
      setCollecting(false);
    }
  };

  const maxViews = Math.max(1, ...(data?.series.map((s) => s.views ?? 0) ?? [1]));

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">Analytics</h1>
          <p className="mt-1 text-sm text-ink-secondary">
            Daily snapshots of real platform metrics. Missing API fields display as{" "}
            <span className="italic">Not available</span> — never estimated.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex gap-1 rounded-lg border border-border bg-surface p-1">
            {(["weekly", "monthly"] as const).map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPeriod(p)}
                className={`rounded-md px-3 py-1 text-xs font-medium capitalize ${
                  period === p ? "bg-accent text-accent-ink" : "text-ink-secondary hover:bg-surface-muted"
                }`}
              >
                {p === "weekly" ? "7 days" : "30 days"}
              </button>
            ))}
          </div>
          <button
            type="button"
            disabled={collecting}
            onClick={handleCollect}
            className="studio-btn-secondary text-xs"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${collecting ? "animate-spin" : ""}`} />
            {collecting ? "Collecting..." : "Collect now"}
          </button>
        </div>
      </div>

      {loading && !data ? (
        <div className="studio-card p-12 text-center text-sm text-ink-muted">Loading snapshots...</div>
      ) : !data ? (
        <div className="studio-card p-12 text-center space-y-3">
          <p className="text-sm text-rose-500">{error || "Could not load analytics snapshots."}</p>
          <button type="button" onClick={() => void load()} className="studio-btn-secondary text-xs">
            <RefreshCw className="h-3.5 w-3.5" />
            Retry
          </button>
        </div>
      ) : (
        <>
          {error && (
            <div className="studio-card border-rose-500/40 bg-rose-500/5 px-4 py-2.5 flex items-center justify-between gap-3 text-xs text-rose-500">
              <span>Refresh failed: {error}. Showing previously loaded data.</span>
              <button type="button" onClick={() => void load()} className="studio-btn-secondary py-1 px-2 text-xs">
                Retry
              </button>
            </div>
          )}
          {/* KPI Totals */}
          <div className="grid grid-cols-2 gap-2.5 sm:gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {(
              [
                ["Views", data.totals.views],
                ["Likes", data.totals.likes],
                ["Comments", data.totals.comments],
                ["Shares", data.totals.shares],
                ["Followers", data.totals.followers]
              ] as Array<[string, number | null]>
            ).map(([label, value], idx) => (
              <div
                key={label}
                className={`studio-card p-3.5 sm:p-4 space-y-1 ${idx === 4 ? "col-span-2 sm:col-span-1" : ""}`}
              >
                <p className="text-[11px] font-medium uppercase tracking-wider text-ink-muted">{label}</p>
                <p className={`text-lg sm:text-xl font-semibold ${value === null ? "text-sm text-ink-muted italic font-normal" : "text-ink font-mono"}`}>
                  {fmtMetric(value)}
                </p>
              </div>
            ))}
          </div>

          {/* Trend Bars */}
          <div className="studio-card p-4 sm:p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <TrendingUp className="h-4 w-4 text-ink-secondary" />
                <h2 className="text-sm font-semibold text-ink">
                  {period === "weekly" ? "Weekly" : "Monthly"} views snapshot trend
                </h2>
              </div>
              {data.lastCollectedAt && (
                <span className="font-mono text-[11px] text-ink-muted">
                  Updated {new Date(data.lastCollectedAt).toLocaleString()}
                </span>
              )}
            </div>

            {data.series.length === 0 ? (
              <div className="py-8 text-center text-xs text-ink-muted">
                <BarChart3 className="mx-auto mb-2 h-6 w-6 opacity-50" />
                No snapshots collected yet. Click <strong>Collect now</strong> once analytics scopes are connected.
              </div>
            ) : (
              <div className="overflow-x-auto no-scrollbar -mx-1 px-1">
                <div className="flex items-end gap-2 h-36 pt-4 min-w-[280px]">
                  {data.series.map((point) => {
                    const pct = point.views !== null ? Math.max(4, Math.round((point.views / maxViews) * 100)) : 2;
                    return (
                      <div key={point.date} className="flex-1 flex flex-col items-center gap-1.5 min-w-[34px]">
                        <span className="font-mono text-[9px] text-ink-muted">
                          {point.views !== null ? point.views.toLocaleString() : "—"}
                        </span>
                        <div className="w-full max-w-[36px] flex items-end h-24 rounded-t bg-surface-muted overflow-hidden">
                          <div className="w-full bg-accent rounded-t" style={{ height: `${pct}%` }} />
                        </div>
                        <span className="font-mono text-[9px] text-ink-muted truncate">
                          {point.date.slice(5)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Platform comparison */}
          <div className="studio-card overflow-hidden">
            <div className="border-b border-border px-4 sm:px-5 py-3.5 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-ink">Platform comparison</h2>
              <span className="sm:hidden text-[10px] text-ink-muted">Swipe →</span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs min-w-[540px]">
                <thead className="bg-surface-elevated text-ink-muted border-b border-border">
                  <tr>
                    <th className="sticky left-0 bg-surface-elevated px-4 sm:px-5 py-2.5 font-medium">Platform</th>
                    <th className="px-4 py-2.5 font-medium">Posts</th>
                    <th className="px-4 py-2.5 font-medium">Views</th>
                    <th className="px-4 py-2.5 font-medium">Likes</th>
                    <th className="px-4 py-2.5 font-medium">Comments</th>
                    <th className="px-4 py-2.5 font-medium">Shares</th>
                    <th className="px-4 py-2.5 font-medium">Followers</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {data.byPlatform.map((row) => (
                    <tr key={row.platform} className="hover:bg-surface-elevated/60">
                      <td className="sticky left-0 bg-surface px-4 sm:px-5 py-3 font-medium text-ink whitespace-nowrap">
                        <span className="inline-flex items-center gap-2">
                          <PlatformIcon platform={row.platform} className="h-4 w-4" />
                          {PLATFORM_LABELS[row.platform]}
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-ink-secondary">{row.postCount}</td>
                      <td className={`px-4 py-3 ${row.views === null ? "text-ink-muted italic" : "font-mono text-ink"}`}>{fmtMetric(row.views)}</td>
                      <td className={`px-4 py-3 ${row.likes === null ? "text-ink-muted italic" : "font-mono text-ink"}`}>{fmtMetric(row.likes)}</td>
                      <td className={`px-4 py-3 ${row.comments === null ? "text-ink-muted italic" : "font-mono text-ink"}`}>{fmtMetric(row.comments)}</td>
                      <td className={`px-4 py-3 ${row.shares === null ? "text-ink-muted italic" : "font-mono text-ink"}`}>{fmtMetric(row.shares)}</td>
                      <td className={`px-4 py-3 ${row.followerCount === null ? "text-ink-muted italic" : "font-mono text-ink"}`}>{fmtMetric(row.followerCount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Best Performers */}
          <div className="studio-card overflow-hidden">
            <div className="border-b border-border px-5 py-3.5">
              <h2 className="text-sm font-semibold text-ink">Best performers</h2>
            </div>
            {data.topVideos.length === 0 ? (
              <p className="px-5 py-8 text-center text-xs text-ink-muted">No published post snapshots yet.</p>
            ) : (
              <div className="divide-y divide-border">
                {data.topVideos.map((v) => (
                  <div key={v.postId} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
                    <button
                      type="button"
                      onClick={() => onOpenVideo(v.videoId)}
                      className="flex items-center gap-2.5 text-left min-w-0 flex-1 hover:underline"
                    >
                      <PlatformIcon platform={v.platform} className="h-4 w-4 shrink-0" />
                      <span className="min-w-0 truncate text-xs font-medium text-ink">
                        {v.title}
                        {(v.accountUsername || v.accountName) && (
                          <span className="ml-1.5 font-normal text-[11px] text-ink-muted">
                            · {formatAccountCompactLabel({
                              platform: v.platform,
                              name: v.accountName,
                              username: v.accountUsername
                            })}
                          </span>
                        )}
                      </span>
                    </button>
                    <div className="flex items-center gap-4 text-[11px] font-mono text-ink-secondary">
                      <span>{v.views !== null ? `${v.views.toLocaleString()} views` : "views: n/a"}</span>
                      <span>{v.likes !== null ? `${v.likes.toLocaleString()} likes` : "likes: n/a"}</span>
                      {v.publishedUrl && (
                        <a href={v.publishedUrl} target="_blank" rel="noreferrer" className="text-ink-muted hover:text-ink">
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
