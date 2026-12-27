import assert from "node:assert/strict";
import test from "node:test";
import {
  composeCaptionWithHashtags,
  validateFacebookMetadata,
  validateInstagramMetadata,
  validateTikTokMetadata,
  validateVideoForPlatforms,
  validateYouTubeMetadata
} from "../src/shared/validation.js";

test("Safe common 9:16 H.264/AAC MP4 passes all 4 platforms", () => {
  const res = validateVideoForPlatforms({
    durationSec: 45,
    width: 1080,
    height: 1920,
    fps: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    sizeBytes: 85 * 1024 * 1024,
    mimeType: "video/mp4"
  });
  for (const p of ["youtube", "instagram", "facebook", "tiktok"] as const) {
    assert.equal(res[p].compatible, true, `${p} should be compatible`);
    assert.equal(res[p].blockers.length, 0);
  }
});

test("120s video blocks Facebook Reels (90s max) while keeping YouTube compatible", () => {
  const res = validateVideoForPlatforms({
    durationSec: 120,
    width: 1080,
    height: 1920,
    fps: 30,
    videoCodec: "h264",
    audioCodec: "aac",
    sizeBytes: 120 * 1024 * 1024,
    mimeType: "video/mp4"
  });
  assert.equal(res.facebook.compatible, false);
  assert.equal(res.youtube.compatible, true);
  assert.equal(res.instagram.compatible, true);
  assert.ok(res.instagram.warnings.length > 0);
});

test("YouTube validation catches < > in title and publishAt without private", () => {
  const bad = validateYouTubeMetadata({
    title: "Bad <title>",
    description: "desc",
    tags: ["one", "two"],
    categoryId: "22",
    defaultLanguage: "en",
    privacyStatus: "public",
    selfDeclaredMadeForKids: false,
    containsSyntheticMedia: false,
    hasPaidProductPlacement: false,
    license: "youtube",
    embeddable: true,
    notifySubscribers: true,
    publishAt: new Date(Date.now() + 86400_000).toISOString()
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some((e) => e.includes("< or >")));
  assert.ok(bad.errors.some((e) => e.includes("private")));
});

test("Instagram warns above 5 hashtags and rejects paid promotion silently", () => {
  const caption = composeCaptionWithHashtags("Hello world", [
    "#one",
    "#two",
    "#three",
    "#four",
    "#five",
    "#six"
  ]);
  const res = validateInstagramMetadata({
    caption,
    shareToFeed: true,
    thumbOffsetMs: null,
    coverUrl: null,
    collaborators: [],
    userTags: [],
    locationId: null,
    audioName: null,
    isAiGenerated: true,
    paidPromotionNote: true
  });
  assert.equal(res.valid, true);
  assert.ok(res.warnings.some((w) => w.includes("5 hashtags")));
  assert.ok(res.warnings.some((w) => w.toLowerCase().includes("paid")));
});

test("Facebook scheduled time rejects past date", () => {
  const res = validateFacebookMetadata({
    title: "Reel",
    description: "Desc",
    videoState: "SCHEDULED",
    scheduledPublishTime: new Date(Date.now() - 60_000).toISOString(),
    place: null,
    isAiGenerated: false,
    paidPromotionNote: false
  });
  assert.equal(res.valid, false);
});

test("TikTok direct mode is blocked when feature flag is off", () => {
  const res = validateTikTokMetadata(
    {
      mode: "direct",
      caption: "Hi",
      privacyLevel: "SELF_ONLY",
      allowComment: false,
      allowDuet: false,
      allowStitch: false,
      isAigc: false,
      brandContentToggle: false,
      brandOrganicToggle: false,
      musicUsageConsent: true,
      videoCoverTimestampMs: 0
    },
    false
  );
  assert.equal(res.valid, false);
});
