/**
 * Isolated local UI preview server (strictly separate from production src/server/*).
 * Serves the real built dist/public frontend with realistic in-memory mock data
 * so you can explore every screen and interaction without cloud credentials.
 */
import crypto from "node:crypto";
import path from "node:path";
import express from "express";
import type { SocialAccountDTO, VideoDTO } from "../src/shared/types.js";
import { validateVideoForPlatforms } from "../src/shared/validation.js";

const PORT = Number(process.env.PREVIEW_PORT || 4173);
const app = express();
app.use(express.json({ limit: "2mb" }));

let signedIn = true;

let accounts: SocialAccountDTO[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    platform: "youtube",
    platformAccountId: "UC9x0AN7BWHpCDHSm9NiJFJQ",
    name: "Studio Lens",
    username: "@studiolens",
    avatarUrl: null,
    status: "connected",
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
    expiresAt: new Date(Date.now() + 18 * 3_600_000).toISOString(),
    refreshExpiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString(),
    scopes: "user.info.basic,video.upload",
    lastError: null,
    updatedAt: new Date().toISOString()
  }
];

const demoVideoId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const videos: VideoDTO[] = [
  {
    id: demoVideoId,
    title: "Color Grading Vertical Reels in 60 Seconds",
    originalFilename: "color-grade-reel-v3.mp4",
    storageKey: "videos/2026-12-27/color-grade-reel-v3.mp4",
    coverKey: null,
    coverUrl: null,
    downloadUrl: "#",
    mimeType: "video/mp4",
    sizeBytes: 84_210_000,
    uploadStatus: "uploaded",
    durationSec: 58.4,
    width: 1080,
    height: 1920,
    fps: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    probeError: null,
    validation: validateVideoForPlatforms({
      durationSec: 58.4,
      width: 1080,
      height: 1920,
      fps: 30,
      videoCodec: "h264",
      audioCodec: "aac",
      sizeBytes: 84_210_000,
      mimeType: "video/mp4"
    }),
    r2DeletedAt: null,
    cleanupEligibleAt: null,
    createdAt: new Date(Date.now() - 25 * 60_000).toISOString(),
    updatedAt: new Date().toISOString(),
    posts: [
      {
        id: "bbbbbbbb-1111-4111-8111-111111111111",
        videoId: demoVideoId,
        socialAccountId: accounts[0].id,
        platform: "youtube",
        metadata: { privacyStatus: "public", containsSyntheticMedia: false, description: "Quick LUT breakdown #colorgrading #reels" },
        status: "published",
        uploadOffset: 84_210_000,
        hasUploadSession: true,
        containerId: null,
        remoteId: "dQw4w9WgXcQ",
        publishedUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        actualPrivacy: "private",
        actualProcessingStatus: "succeeded",
        aiLabelVerified: false,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
        nextAttemptAt: null,
        scheduledFor: null,
        publishedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
        createdAt: new Date(Date.now() - 24 * 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 18 * 60_000).toISOString()
      },
      {
        id: "bbbbbbbb-2222-4222-8222-222222222222",
        videoId: demoVideoId,
        socialAccountId: accounts[1].id,
        platform: "instagram",
        metadata: { isAiGenerated: true, caption: "Quick LUT breakdown in under a minute.\n\n#colorgrading #filmmaking #reels" },
        status: "needs_check",
        uploadOffset: 84_210_000,
        hasUploadSession: false,
        containerId: "180192837465",
        remoteId: null,
        publishedUrl: null,
        actualPrivacy: null,
        actualProcessingStatus: "FINISHED",
        aiLabelVerified: null,
        errorCode: "IG_PUBLISH_TIMEOUT",
        errorMessage: "Publish request timed out mid-flight. Check Instagram before retrying to prevent duplicate post.",
        attempts: 1,
        nextAttemptAt: null,
        scheduledFor: null,
        publishedAt: null,
        createdAt: new Date(Date.now() - 24 * 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 12 * 60_000).toISOString()
      },
      {
        id: "bbbbbbbb-4444-4444-8444-444444444444",
        videoId: demoVideoId,
        socialAccountId: accounts[3].id,
        platform: "tiktok",
        metadata: { mode: "draft", caption: "Quick LUT breakdown in under a minute.\n\n#colorgrading #filmmaking #editing" },
        status: "draft_sent",
        uploadOffset: 84_210_000,
        hasUploadSession: true,
        containerId: null,
        remoteId: "v_inbox_file~74192837465",
        publishedUrl: null,
        actualPrivacy: null,
        actualProcessingStatus: "SEND_TO_USER_INBOX",
        aiLabelVerified: null,
        errorCode: null,
        errorMessage: null,
        attempts: 1,
        nextAttemptAt: null,
        scheduledFor: null,
        publishedAt: new Date(Date.now() - 15 * 60_000).toISOString(),
        createdAt: new Date(Date.now() - 24 * 60_000).toISOString(),
        updatedAt: new Date(Date.now() - 15 * 60_000).toISOString()
      }
    ]
  }
];

app.get("/healthz", (_req, res) => res.json({ ok: true, mode: "demo-preview" }));

app.get("/api/auth/me", (_req, res) => {
  if (!signedIn) {
    res.status(401).json({ authenticated: false });
    return;
  }
  res.json({
    authenticated: true,
    email: "owner@example.com",
    features: { tiktokDirectPost: false },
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

app.post("/api/auth/login", (_req, res) => {
  signedIn = true;
  res.json({ ok: true, email: "owner@example.com", expiresAt: new Date(Date.now() + 86400_000).toISOString() });
});
app.post("/api/auth/logout", (_req, res) => {
  signedIn = false;
  res.json({ ok: true });
});

app.get("/api/accounts", (_req, res) => res.json({ accounts }));
app.post("/api/accounts/:id/disconnect", (req, res) => {
  accounts = accounts.filter((a) => a.id !== req.params.id);
  res.json({ ok: true });
});

app.post("/api/uploads", (req, res) => {
  const videoId = crypto.randomUUID();
  const sizeBytes = Number(req.body.sizeBytes || 10_000_000);
  const partSize = 10 * 1024 * 1024;
  const partCount = Math.max(1, Math.ceil(sizeBytes / partSize));
  const parts = Array.from({ length: partCount }, (_, i) => ({
    partNumber: i + 1,
    url: `http://localhost:${PORT}/mock-r2-put/${videoId}/${i + 1}`
  }));
  videos.unshift({
    id: videoId,
    title: req.body.filename,
    originalFilename: req.body.filename,
    storageKey: `videos/demo/${videoId}.mp4`,
    coverKey: null,
    coverUrl: null,
    downloadUrl: "#",
    mimeType: req.body.mimeType || "video/mp4",
    sizeBytes,
    uploadStatus: "uploading",
    durationSec: 42,
    width: 1080,
    height: 1920,
    fps: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    probeError: null,
    validation: validateVideoForPlatforms({
      durationSec: 42,
      width: 1080,
      height: 1920,
      fps: 30,
      videoCodec: "h264",
      audioCodec: "aac",
      sizeBytes,
      mimeType: "video/mp4"
    }),
    r2DeletedAt: null,
    cleanupEligibleAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    posts: []
  });
  res.status(201).json({ videoId, storageKey: `videos/demo/${videoId}.mp4`, uploadId: "demo", partSize, partCount, parts });
});

app.put("/mock-r2-put/:vid/:part", (_req, res) => {
  res.setHeader("ETag", `"mock-etag-${Date.now()}"`);
  res.status(200).send("");
});

app.post("/api/uploads/:id/complete", (req, res) => {
  const v = videos.find((x) => x.id === req.params.id);
  if (v) v.uploadStatus = "uploaded";
  res.json({
    ok: true,
    videoId: req.params.id,
    probe: { durationSec: 42, width: 1080, height: 1920, fps: 30, videoCodec: "h264", audioCodec: "aac", sizeBytes: v?.sizeBytes ?? 1000, mimeType: "video/mp4" },
    probeError: null,
    validation: v?.validation ?? {}
  });
});

app.post("/api/uploads/:id/abort", (_req, res) => res.json({ ok: true }));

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

app.post("/api/posts/:id/retry", (req, res) => {
  for (const v of videos) {
    const p = v.posts.find((x) => x.id === req.params.id);
    if (p) {
      p.status = "processing";
      p.errorCode = null;
      p.errorMessage = null;
      p.attempts += 1;
      setTimeout(() => {
        p.status = "published";
        p.publishedUrl = "https://instagram.com/reel/demo";
        p.aiLabelVerified = true;
      }, 2500);
    }
  }
  res.json({ ok: true });
});

app.post("/api/posts/:id/mark-resolved", (req, res) => {
  for (const v of videos) {
    const p = v.posts.find((x) => x.id === req.params.id);
    if (p) {
      p.status = req.body.status === "failed" ? "failed" : "published";
      p.errorCode = null;
      p.errorMessage = null;
    }
  }
  res.json({ ok: true });
});

const publicDir = path.resolve(process.cwd(), "dist/public");
app.use(express.static(publicDir));
app.get("*", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));

app.listen(PORT, () => {
  console.log(`[demo-preview] Relay Studio preview running at http://localhost:${PORT}`);
});
