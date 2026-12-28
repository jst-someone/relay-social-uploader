import { Router } from "express";
import { collectDailyAnalytics } from "../analytics.js";
import { requireAuth } from "../auth.js";
import { query } from "../db.js";
import type { AnalyticsSummaryDTO, Platform } from "../../shared/types.js";

export const analyticsRouter = Router();
analyticsRouter.use(requireAuth);

function sumNullable(values: Array<number | null>): number | null {
  const present = values.filter((v): v is number => v !== null && Number.isFinite(v));
  if (present.length === 0) return null;
  return present.reduce((a, b) => a + b, 0);
}

analyticsRouter.get("/summary", async (req, res) => {
  const period = req.query.period === "monthly" ? "monthly" : "weekly";
  const days = period === "monthly" ? 30 : 7;
  const settingsRes = await query<{ value_json: { timezone?: string } }>(
    `SELECT value_json FROM app_settings WHERE key = 'general'`
  );
  const { isValidTimeZone } = await import("../scheduler.js");
  const tzRaw = settingsRes.rows[0]?.value_json?.timezone || "Asia/Kolkata";
  const tz = isValidTimeZone(tzRaw) ? tzRaw : "Asia/Kolkata";
  const todayLocal = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());

  // Latest account snapshot per account
  const accSnaps = await query<{
    platform: Platform;
    views: string | null;
    follower_count: string | null;
    created_at: Date;
  }>(
    `SELECT DISTINCT ON (social_account_id) platform, views, follower_count, created_at
     FROM analytics_snapshots
     WHERE platform_post_id IS NULL
     ORDER BY social_account_id, snapshot_date DESC`
  );

  // Latest per-post snapshot in period (anchored to configured app timezone)
  const postSnaps = await query<{
    post_id: string;
    video_id: string;
    title: string;
    platform: Platform;
    account_name: string | null;
    account_username: string | null;
    published_url: string | null;
    views: string | null;
    likes: string | null;
    comments: string | null;
    shares: string | null;
    snapshot_date: string;
  }>(
    `SELECT DISTINCT ON (s.platform_post_id)
       s.platform_post_id AS post_id,
       pp.video_id,
       COALESCE(v.title, v.original_filename) AS title,
       s.platform,
       sa.name AS account_name,
       sa.username AS account_username,
       pp.published_url,
       s.views::text,
       s.likes::text,
       s.comments::text,
       s.shares::text,
       s.snapshot_date::text
     FROM analytics_snapshots s
     JOIN platform_posts pp ON pp.id = s.platform_post_id
     JOIN videos v ON v.id = pp.video_id
     LEFT JOIN social_accounts sa ON sa.id = pp.social_account_id
     WHERE s.platform_post_id IS NOT NULL
       AND s.snapshot_date >= $2::date - ($1::int - 1)
     ORDER BY s.platform_post_id, s.snapshot_date DESC`,
    [days, todayLocal]
  );

  const seriesRes = await query<{
    date: string;
    views: string | null;
    likes: string | null;
  }>(
    `SELECT snapshot_date::text AS date,
            SUM(views)::text AS views,
            SUM(likes)::text AS likes
     FROM analytics_snapshots
     WHERE platform_post_id IS NOT NULL
       AND snapshot_date >= $2::date - ($1::int - 1)
     GROUP BY snapshot_date
     ORDER BY snapshot_date ASC`,
    [days, todayLocal]
  );

  const postCountRes = await query<{ platform: Platform; cnt: string }>(
    `SELECT platform, COUNT(*)::text AS cnt
     FROM platform_posts
     WHERE status IN ('published', 'draft_sent')
       AND (COALESCE(published_at, updated_at) AT TIME ZONE $2)::date >= $3::date - ($1::int - 1)
     GROUP BY platform`,
    [days, tz, todayLocal]
  );
  const countMap = new Map(postCountRes.rows.map((r) => [r.platform, Number(r.cnt)]));

  const toNum = (v: string | null) => (v != null ? Number(v) : null);

  const platforms: Platform[] = ["youtube", "instagram", "facebook", "tiktok"];
  const byPlatform = platforms.map((p) => {
    const pPosts = postSnaps.rows.filter((r) => r.platform === p);
    const pAccs = accSnaps.rows.filter((r) => r.platform === p);
    return {
      platform: p,
      views: sumNullable(pPosts.map((r) => toNum(r.views))),
      likes: sumNullable(pPosts.map((r) => toNum(r.likes))),
      comments: sumNullable(pPosts.map((r) => toNum(r.comments))),
      shares: sumNullable(pPosts.map((r) => toNum(r.shares))),
      followerCount: sumNullable(pAccs.map((r) => toNum(r.follower_count))),
      postCount: countMap.get(p) ?? 0
    };
  });

  const topVideos = postSnaps.rows
    .map((r) => ({
      postId: r.post_id,
      videoId: r.video_id,
      title: r.title,
      platform: r.platform,
      accountName: r.account_name,
      accountUsername: r.account_username,
      publishedUrl: r.published_url,
      views: toNum(r.views),
      likes: toNum(r.likes),
      comments: toNum(r.comments),
      shares: toNum(r.shares),
      snapshotDate: r.snapshot_date
    }))
    .sort((a, b) => (b.views ?? -1) - (a.views ?? -1))
    .slice(0, 10);

  const latestCollect =
    accSnaps.rows.length > 0
      ? accSnaps.rows.reduce((max, r) => (r.created_at > max ? r.created_at : max), accSnaps.rows[0].created_at).toISOString()
      : null;

  const dto: AnalyticsSummaryDTO = {
    period,
    totals: {
      views: sumNullable(byPlatform.map((b) => b.views)),
      likes: sumNullable(byPlatform.map((b) => b.likes)),
      comments: sumNullable(byPlatform.map((b) => b.comments)),
      shares: sumNullable(byPlatform.map((b) => b.shares)),
      followers: sumNullable(byPlatform.map((b) => b.followerCount))
    },
    byPlatform,
    topVideos,
    series: seriesRes.rows.map((r) => ({
      date: r.date,
      views: toNum(r.views),
      likes: toNum(r.likes)
    })),
    lastCollectedAt: latestCollect
  };
  res.json(dto);
});

analyticsRouter.post("/collect", async (_req, res) => {
  const saved = await collectDailyAnalytics();
  res.json({ ok: true, saved });
});
