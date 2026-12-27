import { config } from "./config.js";
import { query } from "./db.js";
import { recordLog } from "./logger.js";
import { getValidToken } from "./tokens.js";
import type { Platform } from "../shared/types.js";

interface SnapshotMetrics {
  views: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  followerCount: number | null;
  raw: Record<string, unknown>;
}

function toNum(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n) : null;
}

async function fetchYouTubeAccountMetrics(
  channelId: string,
  token: string,
  fetchFn: typeof fetch
): Promise<SnapshotMetrics> {
  const res = await fetchFn(
    `https://www.googleapis.com/youtube/v3/channels?part=statistics&id=${encodeURIComponent(channelId)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) return { views: null, likes: null, comments: null, shares: null, followerCount: null, raw: { status: res.status } };
  const data = (await res.json()) as {
    items?: Array<{ statistics?: { viewCount?: string; subscriberCount?: string; hiddenSubscriberCount?: boolean } }>;
  };
  const stats = data.items?.[0]?.statistics;
  return {
    views: stats?.viewCount != null ? toNum(stats.viewCount) : null,
    likes: null,
    comments: null,
    shares: null,
    followerCount: stats?.hiddenSubscriberCount ? null : stats?.subscriberCount != null ? toNum(stats.subscriberCount) : null,
    raw: (stats ?? {}) as Record<string, unknown>
  };
}

async function fetchYouTubeVideoMetrics(
  videoId: string,
  token: string,
  fetchFn: typeof fetch
): Promise<SnapshotMetrics> {
  const res = await fetchFn(
    `https://www.googleapis.com/youtube/v3/videos?part=statistics&id=${encodeURIComponent(videoId)}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) return { views: null, likes: null, comments: null, shares: null, followerCount: null, raw: { status: res.status } };
  const data = (await res.json()) as {
    items?: Array<{ statistics?: { viewCount?: string; likeCount?: string; commentCount?: string } }>;
  };
  const stats = data.items?.[0]?.statistics;
  return {
    views: stats?.viewCount != null ? toNum(stats.viewCount) : null,
    likes: stats?.likeCount != null ? toNum(stats.likeCount) : null,
    comments: stats?.commentCount != null ? toNum(stats.commentCount) : null,
    shares: null, // YouTube Data API v3 does not expose shareCount on videos.list
    followerCount: null,
    raw: (stats ?? {}) as Record<string, unknown>
  };
}

async function fetchInstagramAccountMetrics(
  igId: string,
  token: string,
  fetchFn: typeof fetch
): Promise<SnapshotMetrics> {
  const url = `https://graph.instagram.com/${config.instagram.graphVersion}/${encodeURIComponent(
    igId
  )}?fields=followers_count,media_count&access_token=${encodeURIComponent(token)}`;
  const res = await fetchFn(url);
  if (!res.ok) return { views: null, likes: null, comments: null, shares: null, followerCount: null, raw: { status: res.status } };
  const data = (await res.json()) as { followers_count?: number; media_count?: number };
  return {
    views: null,
    likes: null,
    comments: null,
    shares: null,
    followerCount: data.followers_count != null ? toNum(data.followers_count) : null,
    raw: data as Record<string, unknown>
  };
}

async function fetchInstagramMediaMetrics(
  mediaId: string,
  token: string,
  fetchFn: typeof fetch
): Promise<SnapshotMetrics> {
  const url = `https://graph.instagram.com/${config.instagram.graphVersion}/${encodeURIComponent(
    mediaId
  )}/insights?metric=views,likes,comments,shares&access_token=${encodeURIComponent(token)}`;
  const res = await fetchFn(url);
  if (!res.ok) return { views: null, likes: null, comments: null, shares: null, followerCount: null, raw: { status: res.status } };
  const data = (await res.json()) as {
    data?: Array<{ name: string; values?: Array<{ value: number }> }>;
  };
  const map: Record<string, number | null> = {};
  for (const row of data.data ?? []) {
    map[row.name] = row.values?.[0]?.value != null ? toNum(row.values[0].value) : null;
  }
  return {
    views: map.views ?? null,
    likes: map.likes ?? null,
    comments: map.comments ?? null,
    shares: map.shares ?? null,
    followerCount: null,
    raw: map
  };
}

async function fetchFacebookAccountMetrics(
  pageId: string,
  token: string,
  fetchFn: typeof fetch
): Promise<SnapshotMetrics> {
  const url = `https://graph.facebook.com/${config.facebook.graphVersion}/${encodeURIComponent(
    pageId
  )}?fields=followers_count,fan_count&access_token=${encodeURIComponent(token)}`;
  const res = await fetchFn(url);
  if (!res.ok) return { views: null, likes: null, comments: null, shares: null, followerCount: null, raw: { status: res.status } };
  const data = (await res.json()) as { followers_count?: number; fan_count?: number };
  return {
    views: null,
    likes: null,
    comments: null,
    shares: null,
    followerCount:
      data.followers_count != null
        ? toNum(data.followers_count)
        : data.fan_count != null
        ? toNum(data.fan_count)
        : null,
    raw: data as Record<string, unknown>
  };
}

async function fetchFacebookReelMetrics(
  videoId: string,
  token: string,
  fetchFn: typeof fetch
): Promise<SnapshotMetrics> {
  const url = `https://graph.facebook.com/${config.facebook.graphVersion}/${encodeURIComponent(
    videoId
  )}/video_insights?metric=blue_reels_play_count,total_video_views&access_token=${encodeURIComponent(token)}`;
  const res = await fetchFn(url);
  if (!res.ok) return { views: null, likes: null, comments: null, shares: null, followerCount: null, raw: { status: res.status } };
  const data = (await res.json()) as {
    data?: Array<{ name: string; values?: Array<{ value: number }> }>;
  };
  const map: Record<string, number | null> = {};
  for (const row of data.data ?? []) {
    map[row.name] = row.values?.[0]?.value != null ? toNum(row.values[0].value) : null;
  }
  return {
    views: map.blue_reels_play_count ?? map.total_video_views ?? null,
    likes: null,
    comments: null,
    shares: null,
    followerCount: null,
    raw: map
  };
}

async function fetchTikTokAccountMetrics(
  token: string,
  fetchFn: typeof fetch
): Promise<SnapshotMetrics> {
  const res = await fetchFn(
    "https://open.tiktokapis.com/v2/user/info/?fields=follower_count,likes_count,video_count",
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!res.ok) return { views: null, likes: null, comments: null, shares: null, followerCount: null, raw: { status: res.status } };
  const data = (await res.json()) as {
    data?: { user?: { follower_count?: number; likes_count?: number; video_count?: number } };
  };
  const u = data.data?.user;
  return {
    views: null,
    likes: u?.likes_count != null ? toNum(u.likes_count) : null,
    comments: null,
    shares: null,
    followerCount: u?.follower_count != null ? toNum(u.follower_count) : null,
    raw: (u ?? {}) as Record<string, unknown>
  };
}

export async function collectDailyAnalytics(fetchFn: typeof fetch = fetch): Promise<number> {
  const accountsRes = await query<{ id: string; platform: Platform; platform_account_id: string }>(
    `SELECT id, platform, platform_account_id FROM social_accounts WHERE status = 'connected'`
  );

  let saved = 0;
  for (const acc of accountsRes.rows) {
    try {
      const { accessToken } = await getValidToken(acc.id);

      let accMetrics: SnapshotMetrics;
      if (acc.platform === "youtube") {
        accMetrics = await fetchYouTubeAccountMetrics(acc.platform_account_id, accessToken, fetchFn);
      } else if (acc.platform === "instagram") {
        accMetrics = await fetchInstagramAccountMetrics(acc.platform_account_id, accessToken, fetchFn);
      } else if (acc.platform === "facebook") {
        accMetrics = await fetchFacebookAccountMetrics(acc.platform_account_id, accessToken, fetchFn);
      } else {
        accMetrics = await fetchTikTokAccountMetrics(accessToken, fetchFn);
      }

      await query(
        `INSERT INTO analytics_snapshots (
           social_account_id, platform_post_id, platform, snapshot_date,
           views, likes, comments, shares, follower_count, raw_json
         ) VALUES ($1, NULL, $2, CURRENT_DATE, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (social_account_id, snapshot_date) WHERE platform_post_id IS NULL
         DO UPDATE SET
           views = COALESCE(EXCLUDED.views, analytics_snapshots.views),
           likes = COALESCE(EXCLUDED.likes, analytics_snapshots.likes),
           comments = COALESCE(EXCLUDED.comments, analytics_snapshots.comments),
           shares = COALESCE(EXCLUDED.shares, analytics_snapshots.shares),
           follower_count = COALESCE(EXCLUDED.follower_count, analytics_snapshots.follower_count),
           raw_json = EXCLUDED.raw_json`,
        [
          acc.id,
          acc.platform,
          accMetrics.views,
          accMetrics.likes,
          accMetrics.comments,
          accMetrics.shares,
          accMetrics.followerCount,
          JSON.stringify(accMetrics.raw)
        ]
      );
      saved++;

      // Fetch per-post snapshots for recent published posts (last 90 days)
      const postsRes = await query<{ id: string; remote_id: string }>(
        `SELECT id, remote_id FROM platform_posts
         WHERE social_account_id = $1
           AND status = 'published'
           AND remote_id IS NOT NULL
           AND published_at >= NOW() - INTERVAL '90 days'
         LIMIT 25`,
        [acc.id]
      );

      for (const post of postsRes.rows) {
        let m: SnapshotMetrics | null = null;
        if (acc.platform === "youtube") {
          m = await fetchYouTubeVideoMetrics(post.remote_id, accessToken, fetchFn);
        } else if (acc.platform === "instagram") {
          m = await fetchInstagramMediaMetrics(post.remote_id, accessToken, fetchFn);
        } else if (acc.platform === "facebook") {
          m = await fetchFacebookReelMetrics(post.remote_id, accessToken, fetchFn);
        }
        if (!m) continue;

        await query(
          `INSERT INTO analytics_snapshots (
             social_account_id, platform_post_id, platform, snapshot_date,
             views, likes, comments, shares, follower_count, raw_json
           ) VALUES ($1, $2, $3, CURRENT_DATE, $4, $5, $6, $7, NULL, $8::jsonb)
           ON CONFLICT (social_account_id, platform_post_id, snapshot_date) WHERE platform_post_id IS NOT NULL
           DO UPDATE SET
             views = COALESCE(EXCLUDED.views, analytics_snapshots.views),
             likes = COALESCE(EXCLUDED.likes, analytics_snapshots.likes),
             comments = COALESCE(EXCLUDED.comments, analytics_snapshots.comments),
             shares = COALESCE(EXCLUDED.shares, analytics_snapshots.shares),
             raw_json = EXCLUDED.raw_json`,
          [acc.id, post.id, acc.platform, m.views, m.likes, m.comments, m.shares, JSON.stringify(m.raw)]
        );
        saved++;
      }
    } catch (err) {
      await recordLog("warn", "analytics", `Failed snapshot for ${acc.platform}: ${err instanceof Error ? err.message : err}`);
    }
  }
  return saved;
}
