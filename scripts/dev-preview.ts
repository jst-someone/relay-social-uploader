/**
 * Isolated local UI preview server (strictly separate from production src/server/*).
 * Serves the real built dist/public frontend with realistic in-memory mock data
 * covering every Relay v2 screen and workflow without cloud credentials.
 */
import crypto from "node:crypto";
import path from "node:path";
import express from "express";
import type {
  AppLogDTO,
  AppSettingsDTO,
  AutomationRuleDTO,
  CalendarPostDTO,
  FolderDTO,
  NotificationDTO,
  ScheduleSlotDTO,
  SocialAccountDTO,
  TemplateDTO,
  VideoDTO
} from "../src/shared/types.js";
import { validateVideoForPlatforms } from "../src/shared/validation.js";

const PORT = Number(process.env.PREVIEW_PORT || 4173);
const app = express();
app.use(express.json({ limit: "4mb" }));

let signedIn = true;

let settings: AppSettingsDTO = {
  timezone: "Asia/Kolkata",
  r2BudgetGb: 10,
  autoCleanupEnabled: false,
  autoCleanupDays: 7,
  automationGlobalPaused: false,
  browserNotificationsEnabled: false
};

let accounts: SocialAccountDTO[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    platform: "youtube",
    platformAccountId: "UC9x0AN7BWHpCDHSm9NiJFJQ",
    name: "Studio Lens",
    username: "@studiolens",
    avatarUrl: null,
    status: "connected",
    defaultAiGenerated: false,
    expiresAt: new Date(Date.now() + 45 * 60_000).toISOString(),
    refreshExpiresAt: null,
    scopes: "youtube.upload youtube.readonly",
    lastError: null,
    updatedAt: new Date().toISOString()
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    platform: "instagram",
    platformAccountId: "17841400987654",
    name: "Studio Lens",
    username: "@studiolens.ig",
    avatarUrl: null,
    status: "connected",
    defaultAiGenerated: true,
    expiresAt: new Date(Date.now() + 52 * 86_400_000).toISOString(),
    refreshExpiresAt: null,
    scopes: "instagram_business_basic,instagram_business_content_publish",
    lastError: null,
    updatedAt: new Date().toISOString()
  },
  {
    id: "33333333-3333-4333-8333-333333333333",
    platform: "facebook",
    platformAccountId: "102938475610293",
    name: "Studio Lens Official",
    username: "Creator Page",
    avatarUrl: null,
    status: "needs_reconnect",
    defaultAiGenerated: false,
    expiresAt: null,
    refreshExpiresAt: null,
    scopes: "pages_show_list,pages_read_engagement,pages_manage_posts",
    lastError: "Session expired — please reconnect your Facebook Page token.",
    updatedAt: new Date().toISOString()
  },
  {
    id: "44444444-4444-4444-8444-444444444444",
    platform: "tiktok",
    platformAccountId: "open_id_741928374",
    name: "Studio Lens",
    username: "@studiolens",
    avatarUrl: null,
    status: "connected",
    defaultAiGenerated: false,
    expiresAt: new Date(Date.now() + 18 * 3_600_000).toISOString(),
    refreshExpiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString(),
    scopes: "user.info.basic,video.upload",
    lastError: null,
    updatedAt: new Date().toISOString()
  }
];

let folders: FolderDTO[] = [
  { id: "f1111111-1111-4111-8111-111111111111", name: "Reels Queue", description: "Vertical shorts ready for daily posting", color: "#3b82f6", videoCount: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
  { id: "f2222222-2222-4222-8222-222222222222", name: "Evergreen", description: "Pinned tutorials", color: "#10b981", videoCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
];

let templates: TemplateDTO[] = [
  { id: "t1", name: "Editing Breakdown", kind: "caption", platform: null, body: "Quick editing tip from today's timeline.\nSave this for your next reel!", hashtags: ["#editing", "#filmmaking", "#reels"], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
];

let slots: ScheduleSlotDTO[] = [
  { id: "s1", label: "Evening slot", dayOfWeek: null, timeOfDay: "18:30", timezone: "Asia/Kolkata", platforms: ["youtube", "instagram", "facebook", "tiktok"], enabled: true, createdAt: new Date().toISOString() }
];

let rules: AutomationRuleDTO[] = [
  { id: "r1", name: "Daily Reels Auto-Queue", folderId: folders[0].id, folderName: folders[0].name, accountIds: [accounts[0].id, accounts[1].id], templateId: "t1", useAi: false, allowUnreviewedAi: false, defaultAiGenerated: false, slotIds: ["s1"], paused: false, lastRunAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }
];

let notifications: NotificationDTO[] = [
  { id: "n1", kind: "tiktok_draft", title: "TikTok draft ready in inbox", message: 'Open TikTok to finish posting "Color Grading Vertical Reels in 60 Seconds".', videoId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", readAt: null, createdAt: new Date(Date.now() - 15 * 60_000).toISOString() },
  { id: "n2", kind: "needs_check", title: "Check instagram before retry", message: "Publish request timed out mid-flight. Verify before retrying.", videoId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", readAt: null, createdAt: new Date(Date.now() - 12 * 60_000).toISOString() }
];

const logs: AppLogDTO[] = [
  { id: 1, level: "info", scope: "runner", message: 'Published "Color Grading Vertical Reels in 60 Seconds" to youtube.', meta: {}, createdAt: new Date(Date.now() - 18 * 60_000).toISOString() },
  { id: 2, level: "warn", scope: "runner", message: "instagram needs check (IG_PUBLISH_TIMEOUT): Publish request timed out mid-flight.", meta: {}, createdAt: new Date(Date.now() - 12 * 60_000).toISOString() }
];

const demoVideoId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const videos: VideoDTO[] = [
  {
    id: demoVideoId,
    title: "Color Grading Vertical Reels in 60 Seconds",
    defaultCaption: "Quick LUT breakdown #colorgrading #reels",
    originalFilename: "color-grade-reel-v3.mp4",
    storageKey: "videos/2026-12-27/color-grade-reel-v3.mp4",
    coverKey: null,
    coverUrl: null,
    downloadUrl: "#",
    mimeType: "video/mp4",
    sizeBytes: 84_210_000,
    uploadStatus: "uploaded",
    folderId: folders[0].id,
    tags: ["colorgrading", "tutorial"],
    fileHash: "9f86d081884c7d659a2feaa0c55ad015",
    keep: true,
    durationSec: 58.4,
    width: 1080,
    height: 1920,
    fps: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    probeError: null,
    validation: validateVideoForPlatforms({ durationSec: 58.4, width: 1080, height: 1920, fps: 30, videoCodec: "h264", audioCodec: "aac", sizeBytes: 84_210_000, mimeType: "video/mp4" }),
    r2DeletedAt: null,
    cleanupEligibleAt: null,
    createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
    posts: [
      { id: "bbbbbbbb-1111-4111-8111-111111111111", videoId: demoVideoId, socialAccountId: accounts[0].id, accountName: "Studio Lens", platform: "youtube", metadata: { privacyStatus: "public", containsSyntheticMedia: false, description: "Quick LUT breakdown #colorgrading #reels" }, status: "published", uploadOffset: 84_210_000, hasUploadSession: true, containerId: null, remoteId: "dQw4w9WgXcQ", publishedUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", actualPrivacy: "private", actualProcessingStatus: "succeeded", aiLabelVerified: false, errorCode: null, errorMessage: null, attempts: 1, nextAttemptAt: null, scheduledFor: null, publishedAt: new Date(Date.now() - 18 * 60_000).toISOString(), createdAt: new Date(Date.now() - 24 * 60_000).toISOString(), updatedAt: new Date(Date.now() - 18 * 60_000).toISOString() },
      { id: "bbbbbbbb-2222-4222-8222-222222222222", videoId: demoVideoId, socialAccountId: accounts[1].id, accountName: "Studio Lens", platform: "instagram", metadata: { isAiGenerated: true, caption: "Quick LUT breakdown in under a minute.\n\n#colorgrading #filmmaking #reels" }, status: "needs_check", uploadOffset: 84_210_000, hasUploadSession: false, containerId: "180192837465", remoteId: null, publishedUrl: null, actualPrivacy: null, actualProcessingStatus: "FINISHED", aiLabelVerified: null, errorCode: "IG_PUBLISH_TIMEOUT", errorMessage: "Publish request timed out mid-flight. Check Instagram before retrying to prevent duplicate post.", attempts: 1, nextAttemptAt: null, scheduledFor: null, publishedAt: null, createdAt: new Date(Date.now() - 24 * 60_000).toISOString(), updatedAt: new Date(Date.now() - 12 * 60_000).toISOString() },
      { id: "bbbbbbbb-4444-4444-8444-444444444444", videoId: demoVideoId, socialAccountId: accounts[3].id, accountName: "Studio Lens", platform: "tiktok", metadata: { mode: "draft", caption: "Quick LUT breakdown in under a minute.\n\n#colorgrading #filmmaking #editing" }, status: "draft_sent", uploadOffset: 84_210_000, hasUploadSession: true, containerId: null, remoteId: "v_inbox_file~74192837465", publishedUrl: null, actualPrivacy: null, actualProcessingStatus: "SEND_TO_USER_INBOX", aiLabelVerified: null, errorCode: null, errorMessage: null, attempts: 1, nextAttemptAt: null, scheduledFor: null, publishedAt: new Date(Date.now() - 15 * 60_000).toISOString(), createdAt: new Date(Date.now() - 24 * 60_000).toISOString(), updatedAt: new Date(Date.now() - 15 * 60_000).toISOString() }
    ]
  }
];

app.get("/healthz", (_req, res) => res.json({ ok: true, mode: "demo-preview" }));
app.get("/api/auth/me", (_req, res) => {
  if (!signedIn) return res.status(401).json({ authenticated: false });
  res.json({
    authenticated: true,
    email: "owner@example.com",
    features: { tiktokDirectPost: false, llmConfigured: false, llmModel: "gpt-4o-mini", analyticsScopesEnabled: false },
    providersConfigured: { google: true, facebook: true, instagram: true, tiktok: true },
    redirectUris: {
      google: "https://your-app.onrender.com/api/oauth/google/callback",
      facebook: "https://your-app.onrender.com/api/oauth/facebook/callback",
      instagram: "https://your-app.onrender.com/api/oauth/instagram/callback",
      tiktok: "https://your-app.onrender.com/api/oauth/tiktok/callback"
    },
    r2CleanupDays: 7
  });
});
app.post("/api/auth/login", (_req, res) => { signedIn = true; res.json({ ok: true, email: "owner@example.com", expiresAt: new Date(Date.now() + 86400_000).toISOString() }); });
app.post("/api/auth/logout", (_req, res) => { signedIn = false; res.json({ ok: true }); });

app.get("/api/accounts", (_req, res) => res.json({ accounts }));
app.patch("/api/accounts/:id", (req, res) => {
  const a = accounts.find((x) => x.id === req.params.id);
  if (a) a.defaultAiGenerated = Boolean(req.body.defaultAiGenerated);
  res.json({ ok: true });
});
app.post("/api/accounts/:id/disconnect", (req, res) => { accounts = accounts.filter((a) => a.id !== req.params.id); res.json({ ok: true }); });

app.get("/api/videos", (_req, res) => res.json({ videos }));
app.get("/api/videos/:id", (req, res) => {
  const v = videos.find((x) => x.id === req.params.id);
  if (!v) return res.status(404).json({ error: "Not found" });
  res.json({ video: v });
});
app.delete("/api/videos/:id", (req, res) => {
  const idx = videos.findIndex((x) => x.id === req.params.id);
  if (idx >= 0) videos.splice(idx, 1);
  res.json({ ok: true });
});

app.get("/api/calendar", (_req, res) => {
  const posts: CalendarPostDTO[] = videos.flatMap((v) => v.posts.map((p) => ({ ...p, videoTitle: v.title || v.originalFilename, coverUrl: v.coverUrl })));
  res.json({ posts });
});
app.get("/api/calendar/slots", (_req, res) => res.json({ slots }));
app.post("/api/calendar/slots", (req, res) => {
  const s: ScheduleSlotDTO = { id: crypto.randomUUID(), label: req.body.label ?? null, dayOfWeek: req.body.dayOfWeek ?? null, timeOfDay: req.body.timeOfDay, timezone: req.body.timezone || "UTC", platforms: req.body.platforms || ["youtube"], enabled: true, createdAt: new Date().toISOString() };
  slots.push(s);
  res.status(201).json({ slot: s });
});
app.delete("/api/calendar/slots/:id", (req, res) => { slots = slots.filter((s) => s.id !== req.params.id); res.json({ ok: true }); });
app.get("/api/calendar/next-slot", (_req, res) => res.json({ nextSlotUtc: new Date(Date.now() + 3 * 3600_000).toISOString() }));

app.get("/api/ai/templates", (_req, res) => res.json({ templates }));
app.post("/api/ai/templates", (req, res) => {
  const t: TemplateDTO = { id: crypto.randomUUID(), ...req.body, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  templates.unshift(t);
  res.status(201).json({ template: t });
});
app.delete("/api/ai/templates/:id", (req, res) => { templates = templates.filter((t) => t.id !== req.params.id); res.json({ ok: true }); });

app.get("/api/library/folders", (_req, res) => res.json({ folders }));
app.post("/api/library/folders", (req, res) => {
  const f: FolderDTO = { id: crypto.randomUUID(), name: req.body.name, description: null, color: "#6366f1", videoCount: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  folders.push(f);
  res.status(201).json({ folder: f });
});
app.delete("/api/library/folders/:id", (req, res) => { folders = folders.filter((f) => f.id !== req.params.id); res.json({ ok: true }); });
app.get("/api/library/storage", (_req, res) => res.json({ usedBytes: 84_210_000, keptBytes: 84_210_000, activeVideos: 1, budgetGb: settings.r2BudgetGb, autoCleanupEnabled: settings.autoCleanupEnabled, autoCleanupDays: settings.autoCleanupDays }));
app.get("/api/library/duplicates", (_req, res) => res.json({ matches: [] }));
app.patch("/api/library/videos/:id", (req, res) => {
  const v = videos.find((x) => x.id === req.params.id);
  if (v) Object.assign(v, req.body);
  res.json({ ok: true });
});

app.get("/api/automation", (_req, res) => res.json({ globalPaused: settings.automationGlobalPaused, rules }));
app.post("/api/automation/global-pause", (req, res) => { settings.automationGlobalPaused = Boolean(req.body.paused); res.json({ ok: true, globalPaused: settings.automationGlobalPaused }); });
app.post("/api/automation", (req, res) => {
  const f = folders.find((x) => x.id === req.body.folderId);
  const r: AutomationRuleDTO = { id: crypto.randomUUID(), folderName: f?.name ?? "Folder", paused: false, lastRunAt: null, ...req.body, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  rules.unshift(r);
  res.status(201).json({ rule: r });
});
app.patch("/api/automation/:id", (req, res) => { const r = rules.find((x) => x.id === req.params.id); if (r) r.paused = Boolean(req.body.paused); res.json({ ok: true }); });
app.delete("/api/automation/:id", (req, res) => { rules = rules.filter((r) => r.id !== req.params.id); res.json({ ok: true }); });
app.post("/api/automation/run-now", (_req, res) => res.json({ ok: true, queued: 0 }));

app.get("/api/analytics/summary", (req, res) => res.json({
  period: req.query.period === "monthly" ? "monthly" : "weekly",
  totals: { views: 14280, likes: 1120, comments: 84, shares: null, followers: 4850 },
  byPlatform: [
    { platform: "youtube", views: 9420, likes: 640, comments: 52, shares: null, followerCount: 2100, postCount: 1 },
    { platform: "instagram", views: 4860, likes: 480, comments: 32, shares: null, followerCount: 1850, postCount: 1 },
    { platform: "facebook", views: null, likes: null, comments: null, shares: null, followerCount: 900, postCount: 0 },
    { platform: "tiktok", views: null, likes: null, comments: null, shares: null, followerCount: null, postCount: 1 }
  ],
  topVideos: [
    { postId: "bbbbbbbb-1111-4111-8111-111111111111", videoId: demoVideoId, title: "Color Grading Vertical Reels in 60 Seconds", platform: "youtube", publishedUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", views: 9420, likes: 640, comments: 52, shares: null, snapshotDate: new Date().toISOString().slice(0, 10) }
  ],
  series: [
    { date: "2026-12-23", views: 2100, likes: 180 },
    { date: "2026-12-24", views: 3400, likes: 270 },
    { date: "2026-12-25", views: 2950, likes: 220 },
    { date: "2026-12-26", views: 5830, likes: 450 }
  ],
  lastCollectedAt: new Date().toISOString()
}));
app.post("/api/analytics/collect", (_req, res) => res.json({ ok: true, saved: 4 }));

app.get("/api/notifications", (_req, res) => res.json({ notifications, unreadCount: notifications.filter((n) => !n.readAt).length }));
app.post("/api/notifications/:id/read", (req, res) => { const n = notifications.find((x) => x.id === req.params.id); if (n) n.readAt = new Date().toISOString(); res.json({ ok: true }); });
app.post("/api/notifications/read-all", (_req, res) => { for (const n of notifications) n.readAt = new Date().toISOString(); res.json({ ok: true }); });

app.get("/api/settings", (_req, res) => res.json({ settings }));
app.patch("/api/settings", (req, res) => { settings = { ...settings, ...req.body }; res.json({ settings }); });
app.get("/api/settings/logs", (_req, res) => res.json({ logs }));
app.get("/api/settings/backup", (_req, res) => res.json({ version: 2, exportedAt: new Date().toISOString(), settings, folders, templates, scheduleSlots: slots, automationRules: rules }));
app.post("/api/settings/restore", (_req, res) => res.json({ ok: true }));

const publicDir = path.resolve(process.cwd(), "dist/public");
app.use(express.static(publicDir));
app.get("*", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));

app.listen(PORT, "127.0.0.1", () => console.log(`[demo-preview] Relay Studio v2 preview at http://127.0.0.1:${PORT}`));
