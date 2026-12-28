import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  checkTokenExpiryForSchedule,
  composePlatformCaption,
  extractInstagramMentions,
  formatHashtagTrimNote,
  formatProviderFailureReason,
  normalizeHashtags,
  validateInstagramMetadata,
  validateInstagramUsername,
  validateYouTubeMetadata
} from "../src/shared/validation.js";
import { preflightMediaUrl } from "../src/server/http.js";
import { checkInstagramPublishingLimit } from "../src/server/providers/instagram.js";
import type { InstagramMetadata, YouTubeMetadata } from "../src/shared/types.js";

const makeTags = (count: number) => Array.from({ length: count }, (_, i) => `#tag${i + 1}`);

function baseIgMeta(overrides: Partial<InstagramMetadata> = {}): InstagramMetadata {
  return {
    caption: "Hello Reel",
    shareToFeed: true,
    thumbOffsetMs: 1000,
    coverUrl: null,
    collaborators: [],
    userTags: [],
    locationId: null,
    audioName: null,
    isAiGenerated: false,
    paidPromotionNote: false,
    ...overrides
  };
}

function baseYtMeta(overrides: Partial<YouTubeMetadata> = {}): YouTubeMetadata {
  return {
    title: "Test video",
    description: "Desc",
    tags: [],
    categoryId: "22",
    defaultLanguage: "en",
    privacyStatus: "public",
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: false,
    hasPaidProductPlacement: false,
    license: "youtube",
    embeddable: true,
    notifySubscribers: true,
    publishAt: null,
    ...overrides
  };
}

test("composePlatformCaption handles 0, 5, 20, and 61 hashtags while keeping FIRST tags and prose", () => {
  // 0 tags
  const zero = composePlatformCaption("Pure caption text.", [], "instagram");
  assert.equal(zero.caption, "Pure caption text.");
  assert.equal(zero.totalHashtags, 0);
  assert.equal(zero.usedHashtags, 0);
  assert.equal(zero.droppedHashtags, 0);
  assert.equal(formatHashtagTrimNote("instagram", zero), null);

  // 5 tags — nothing dropped on any platform
  const fiveTags = makeTags(5);
  const ig5 = composePlatformCaption("Check this out", fiveTags, "instagram");
  assert.equal(ig5.usedHashtags, 5);
  assert.equal(ig5.droppedHashtags, 0);
  assert.equal(formatHashtagTrimNote("instagram", ig5), null);

  // 20 tags — IG gets first 5, YT gets first 15, FB & TikTok keep all 20
  const twentyTags = makeTags(20);
  const ig20 = composePlatformCaption("Main caption prose!", twentyTags, "instagram");
  assert.equal(ig20.totalHashtags, 20);
  assert.equal(ig20.usedHashtags, 5);
  assert.equal(ig20.droppedHashtags, 15);
  assert.equal(ig20.caption, "Main caption prose!\n\n#tag1 #tag2 #tag3 #tag4 #tag5");
  assert.equal(formatHashtagTrimNote("instagram", ig20), "Instagram will use 5 of 20 hashtags");

  const yt20 = composePlatformCaption("Main caption prose!", twentyTags, "youtube");
  assert.equal(yt20.usedHashtags, 15);
  assert.equal(yt20.droppedHashtags, 5);
  assert.ok(yt20.caption.startsWith("Main caption prose!\n\n"));
  assert.ok(yt20.caption.includes("#tag15"));
  assert.ok(!yt20.caption.includes("#tag16"));
  assert.equal(formatHashtagTrimNote("youtube", yt20), "YouTube will use 15 of 20 hashtags");

  const fb20 = composePlatformCaption("Main caption prose!", twentyTags, "facebook");
  assert.equal(fb20.usedHashtags, 20);
  assert.equal(fb20.droppedHashtags, 0);

  const tt20 = composePlatformCaption("Main caption prose!", twentyTags, "tiktok");
  assert.equal(tt20.usedHashtags, 20);
  assert.equal(tt20.droppedHashtags, 0);

  // 61 tags — YouTube caps at 15 (never >60), IG caps at 5, FB keeps all 61
  const sixtyOne = makeTags(61);
  const yt61 = composePlatformCaption("Big drop", sixtyOne, "youtube");
  assert.equal(yt61.usedHashtags, 15);
  assert.equal(yt61.droppedHashtags, 46);
  const fb61 = composePlatformCaption("Big drop", sixtyOne, "facebook");
  assert.equal(fb61.usedHashtags, 61);
  const ig61 = composePlatformCaption("Big drop", sixtyOne, "instagram");
  assert.equal(ig61.usedHashtags, 5);
});

test("composePlatformCaption respects explicit Instagram override up to API hard limit 30", () => {
  const tenTags = makeTags(10).join(" ");
  const text = `Custom IG text ${tenTags}`;
  const overrideRes = composePlatformCaption(text, makeTags(5), "instagram", {
    isExplicitOverride: true
  });
  assert.equal(overrideRes.caption, text);
  assert.equal(overrideRes.usedHashtags, 10);
  assert.equal(overrideRes.droppedHashtags, 0);

  const check10 = validateInstagramMetadata(baseIgMeta({ caption: overrideRes.caption }));
  assert.equal(check10.valid, true);
  assert.ok(check10.warnings.some((w) => w.includes("5 hashtags")));

  const check31 = validateInstagramMetadata(baseIgMeta({ caption: makeTags(31).join(" ") }));
  assert.equal(check31.valid, false);
  assert.ok(check31.errors.some((e) => e.includes("30 hashtags")));
});

test("composePlatformCaption trims excess inline hashtags and keeps prose intact", () => {
  const res = composePlatformCaption(
    "Launching today #one #two #three #four #five #six #seven #eight",
    [],
    "instagram"
  );
  assert.equal(res.totalHashtags, 8);
  assert.equal(res.usedHashtags, 5);
  assert.equal(res.droppedHashtags, 3);
  assert.equal(res.caption, "Launching today #one #two #three #four #five");
});

test("composePlatformCaption trims trailing TikTok hashtags to stay within 2200 chars", () => {
  const longBase = "A".repeat(2175);
  const res = composePlatformCaption(longBase, ["#first12345", "#second12345", "#third12345"], "tiktok");
  assert.ok(res.caption.length <= 2200);
  assert.ok(res.caption.startsWith(longBase));
  assert.equal(res.usedHashtags, 1);
  assert.equal(res.droppedHashtags, 2);
});

test("normalizeHashtags splits newline, comma, and space-separated pastes", () => {
  const tags = normalizeHashtags(["alpha\nbeta\r\ngamma, delta  #epsilon"]);
  assert.deepEqual(tags, ["#alpha", "#beta", "#gamma", "#delta", "#epsilon"]);
});

test("validateYouTubeMetadata warns on >15 and >60 description hashtags", () => {
  const warn16 = validateYouTubeMetadata(baseYtMeta({ description: makeTags(16).join(" ") }));
  assert.equal(warn16.valid, true);
  assert.ok(warn16.warnings.some((w) => w.includes("15 or fewer")));

  const warn61 = validateYouTubeMetadata(baseYtMeta({ description: makeTags(61).join(" ") }));
  assert.equal(warn61.valid, true);
  assert.ok(warn61.warnings.some((w) => w.includes("ignores ALL hashtags")));
});

test("Instagram username, collaborator, userTag, and mention validation", () => {
  assert.deepEqual(validateInstagramUsername("@alice._1"), {
    valid: true,
    normalized: "alice._1"
  });
  assert.equal(validateInstagramUsername("@bad user!").valid, false);
  assert.equal(validateInstagramUsername(`@${"a".repeat(31)}`).valid, false);

  assert.deepEqual(extractInstagramMentions("Thanks @alice.dev and me@example.com plus (@bob_2)"), [
    "alice.dev",
    "bob_2"
  ]);

  const invalidCollab = validateInstagramMetadata(
    baseIgMeta({ collaborators: ["valid_user", "bad!name"] })
  );
  assert.equal(invalidCollab.valid, false);
  assert.ok(invalidCollab.errors.some((e) => e.includes("Collaborator")));
  assert.ok(invalidCollab.warnings.some((w) => w.toLowerCase().includes("private or nonexistent")));

  const invalidMention = validateInstagramMetadata(
    baseIgMeta({ caption: `Shoutout @${"x".repeat(32)}` })
  );
  assert.equal(invalidMention.valid, false);
  assert.ok(invalidMention.errors.some((e) => e.includes("Caption mention")));
});

test("checkTokenExpiryForSchedule blocks scheduling past Meta token expiry or YT/TT refresh expiry", () => {
  const future = new Date(Date.now() + 10 * 24 * 3600 * 1000).toISOString();
  const soon = new Date(Date.now() + 2 * 24 * 3600 * 1000).toISOString();

  const fbBlocked = checkTokenExpiryForSchedule({
    platform: "facebook",
    accountName: "My Page",
    expiresAt: soon,
    refreshExpiresAt: null,
    scheduledFor: future
  });
  assert.equal(fbBlocked.ok, false);
  assert.ok(fbBlocked.blocker?.includes("Reconnect in Connections"));

  const igNeverExpires = checkTokenExpiryForSchedule({
    platform: "instagram",
    accountName: "My IG",
    expiresAt: null,
    refreshExpiresAt: null,
    scheduledFor: future
  });
  assert.equal(igNeverExpires.ok, true);

  // YouTube auto-refreshes access_token, so short expiresAt is fine if refreshExpiresAt is null
  const ytAutoRefresh = checkTokenExpiryForSchedule({
    platform: "youtube",
    accountName: "My Channel",
    expiresAt: soon,
    refreshExpiresAt: null,
    scheduledFor: future
  });
  assert.equal(ytAutoRefresh.ok, true);

  const ttDeadRefresh = checkTokenExpiryForSchedule({
    platform: "tiktok",
    accountName: "My TT",
    expiresAt: soon,
    refreshExpiresAt: soon,
    scheduledFor: future
  });
  assert.equal(ttDeadRefresh.ok, false);
  assert.ok(ttDeadRefresh.blocker?.includes("refresh token expires"));
});

test("checkInstagramPublishingLimit handles available, exhausted, and degraded error states", async () => {
  const okRes = await checkInstagramPublishingLimit("17841400000", "tok", async () => {
    return new Response(
      JSON.stringify({ data: [{ quota_usage: 3, config: { quota_total: 50, quota_duration: 86400 } }] }),
      { status: 200 }
    );
  });
  assert.equal(okRes.checked, true);
  assert.equal(okRes.exhausted, false);
  assert.equal(okRes.remaining, 47);

  const fullRes = await checkInstagramPublishingLimit("17841400000", "tok", async () => {
    return new Response(
      JSON.stringify({ data: [{ quota_usage: 50, config: { quota_total: 50, quota_duration: 86400 } }] }),
      { status: 200 }
    );
  });
  assert.equal(fullRes.checked, true);
  assert.equal(fullRes.exhausted, true);
  assert.equal(fullRes.remaining, 0);

  const failRes = await checkInstagramPublishingLimit("17841400000", "tok", async () => {
    return new Response(JSON.stringify({ error: { message: "missing permission" } }), { status: 403 });
  });
  assert.equal(failRes.checked, false);
  assert.equal(failRes.exhausted, false);
  assert.ok(failRes.warning?.includes("HTTP 403"));
});

test("preflightMediaUrl uses GET Range bytes=0-0 and validates 206 Content-Range, 200 fallback, MIME, and errors", async () => {
  await preflightMediaUrl(
    "https://b2.example/video.mp4",
    1024,
    async (_url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(init?.method, "GET");
      assert.equal(headers.get("range"), "bytes=0-0");
      return new Response(new Uint8Array([0]), {
        status: 206,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-0/1024" }
      });
    }
  );

  // Also passes when server ignores Range and returns 200 OK with matching Content-Length
  await preflightMediaUrl(
    "https://b2.example/video-200.mp4",
    1024,
    async () =>
      new Response(new Uint8Array([0]), {
        status: 200,
        headers: { "content-type": "video/mp4", "content-length": "1024" }
      })
  );

  await assert.rejects(
    () =>
      preflightMediaUrl("https://b2.example/missing.mp4", 1024, async () => {
        return new Response(null, { status: 404 });
      }),
    (err: { code?: string; retryable?: boolean }) =>
      err.code === "STORAGE_MEDIA_UNREACHABLE" && err.retryable === false
  );

  await assert.rejects(
    () =>
      preflightMediaUrl("https://b2.example/forbidden.mp4", 1024, async () => {
        return new Response(null, { status: 403 });
      }),
    (err: { code?: string; httpStatus?: number }) =>
      err.code === "STORAGE_MEDIA_UNREACHABLE" && err.httpStatus === 403
  );

  await assert.rejects(
    () =>
      preflightMediaUrl("https://b2.example/bad.html", 1024, async () => {
        return new Response(null, {
          status: 206,
          headers: { "content-type": "text/html", "content-range": "bytes 0-0/1024" }
        });
      }),
    (err: { code?: string }) => err.code === "STORAGE_MEDIA_UNREACHABLE"
  );

  await assert.rejects(
    () =>
      preflightMediaUrl("https://b2.example/wrong-size.mp4", 1024, async () => {
        return new Response(new Uint8Array([0]), {
          status: 206,
          headers: { "content-type": "video/mp4", "content-range": "bytes 0-0/999" }
        });
      }),
    (err: { code?: string; message?: string }) =>
      err.code === "STORAGE_MEDIA_UNREACHABLE" && Boolean(err.message?.includes("size mismatch"))
  );
});

test("formatProviderFailureReason maps all key failure categories cleanly", () => {
  assert.equal(formatProviderFailureReason("9/2207042", "Publishing limit reached").category, "quota");
  assert.equal(formatProviderFailureReason("190", "Error validating access token").category, "auth");
  assert.equal(formatProviderFailureReason("IG_CONTAINER_ERROR", "Blocked due to copyright music").category, "copyright");
  assert.equal(formatProviderFailureReason("368", "Temporarily blocked from posting").category, "restricted");
  assert.equal(formatProviderFailureReason("STORAGE_MEDIA_UNREACHABLE", "HTTP 404").category, "media_fetch");
  assert.equal(formatProviderFailureReason("IG_CONTAINER_ERROR", "Invalid collaborator username").category, "invalid_mention");
});

test("migration 006 and videos/automation routes support explicit republish safely", () => {
  const mig = fs.readFileSync(
    path.resolve("migrations/006_allow_republish_and_tick.sql"),
    "utf8"
  );
  assert.ok(mig.includes("DROP CONSTRAINT IF EXISTS platform_posts_video_id_social_account_id_key"));
  assert.ok(mig.includes("idx_platform_posts_active_unique"));

  const videos = fs.readFileSync(path.resolve("src/server/routes/videos.ts"), "utf8");
  assert.ok(videos.includes("allowRepublish"));
  assert.ok(videos.includes('"already_published"'));
  assert.ok(videos.includes("checkInstagramPublishingLimit"));

  const automation = fs.readFileSync(path.resolve("src/server/automation.ts"), "utf8");
  assert.ok(!automation.includes("ON CONFLICT (video_id, social_account_id)"));
  assert.ok(automation.includes("WHERE NOT EXISTS"));
});
