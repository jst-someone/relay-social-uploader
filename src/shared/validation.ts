import type {
  Platform,
  PlatformCompatibility,
  ValidationMap,
  VideoProbeInfo,
  YouTubeMetadata,
  InstagramMetadata,
  FacebookMetadata,
  TikTokMetadata
} from "./types.js";

export const SAFE_COMMON_FORMAT = {
  container: "MP4",
  videoCodec: "h264",
  audioCodec: "aac",
  width: 1080,
  height: 1920,
  fps: 30,
  minDurationSec: 3,
  maxDurationSec: 90,
  maxSizeBytes: 300 * 1024 * 1024 // 300 MB
};

const HASHTAG_REGEX = /#[\p{L}\p{M}\p{N}_]+/gu;

export function extractHashtags(text: string): string[] {
  const matches = text.match(HASHTAG_REGEX) ?? [];
  return Array.from(new Set(matches.map((tag) => tag.toLowerCase())));
}

export function normalizeHashtags(tags: string[]): string[] {
  const cleaned = tags
    .flatMap((t) => t.split(/[\s,]+/))
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (t.startsWith("#") ? t : `#${t}`).replace(/[^\p{L}\p{M}\p{N}_#]/gu, ""))
    .filter((t) => t.length > 1);
  return Array.from(new Set(cleaned));
}

export const PLATFORM_HASHTAG_LIMITS = {
  instagram: 5,
  instagramOverrideHard: 30,
  youtube: 15,
  youtubeHard: 60,
  facebook: Infinity,
  tiktok: Infinity
} as const;

export interface PlatformCaptionResult {
  caption: string;
  totalHashtags: number;
  usedHashtags: number;
  droppedHashtags: number;
  droppedTags: string[];
  keptTags: string[];
}

function extractHashtagsOrdered(text: string): string[] {
  const matches = text.match(HASHTAG_REGEX) ?? [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const tag of matches) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push(tag);
  }
  return ordered;
}

function stripExcessInlineHashtags(text: string, keepLower: Set<string>): string {
  // Only collapse horizontal spaces immediately around a REMOVED tag; keep unrelated blank lines/spaces and duplicate kept tags
  let removedAny = false;
  const out = text.replace(/[ \t]*(#[\p{L}\p{M}\p{N}_]+)[ \t]*/gu, (full, tag: string) => {
    if (keepLower.has(tag.toLowerCase())) return full;
    removedAny = true;
    const hadLeading = /^[ \t]/.test(full);
    const hadTrailing = /[ \t]$/.test(full);
    return hadLeading && hadTrailing ? " " : "";
  });
  return removedAny ? out.replace(/[ \t]+(\r?\n)/g, "$1").trim() : text.trim();
}

export function composeCaptionWithHashtags(caption: string, hashtags: string[]): string {
  const base = caption.trim();
  const existing = new Set(extractHashtags(base));
  const extra = normalizeHashtags(hashtags).filter((t) => !existing.has(t.toLowerCase()));
  if (extra.length === 0) return base;
  return base ? `${base}\n\n${extra.join(" ")}` : extra.join(" ");
}

/**
 * Composes a platform-specific caption by keeping the FIRST hashtags (owner
 * orders by importance) and trimming trailing excess tags to the platform's
 * safe cap while preserving caption prose.
 * - Instagram: first 5 (unless explicit override, which merges separate hashtags up to 30 API limit)
 * - Facebook: keep all
 * - YouTube description: at most 15 (14 when reserving room for auto #Shorts)
 * - TikTok: keep all that fit within the 2200-char caption limit
 */
export function composePlatformCaption(
  caption: string,
  hashtags: string[],
  platform: Platform,
  options?: { isExplicitOverride?: boolean; maxHashtagsOverride?: number }
): PlatformCaptionResult {
  const base = caption.trim();
  const inlineTags = extractHashtagsOrdered(base);
  const inlineLower = new Set(inlineTags.map((t) => t.toLowerCase()));
  const extraTags = normalizeHashtags(hashtags).filter((t) => !inlineLower.has(t.toLowerCase()));
  const allOrdered = [...inlineTags, ...extraTags];

  if (platform === "instagram" && options?.isExplicitOverride) {
    // Merge separate hashtags up to Instagram's 30 API hard limit instead of silently discarding them
    const room = Math.max(0, PLATFORM_HASHTAG_LIMITS.instagramOverrideHard - inlineTags.length);
    const mergedExtra = extraTags.slice(0, room);
    const finalCaption =
      mergedExtra.length > 0
        ? base
          ? `${base}\n\n${mergedExtra.join(" ")}`
          : mergedExtra.join(" ")
        : base;
    const keptTags = [...inlineTags, ...mergedExtra];
    const keptLower = new Set(keptTags.map((t) => t.toLowerCase()));
    const droppedTags = allOrdered.filter((t) => !keptLower.has(t.toLowerCase()));
    return {
      caption: finalCaption,
      totalHashtags: allOrdered.length,
      usedHashtags: keptTags.length,
      droppedHashtags: droppedTags.length,
      droppedTags,
      keptTags
    };
  }

  const maxTags = options?.maxHashtagsOverride ?? PLATFORM_HASHTAG_LIMITS[platform];
  const keptByCount = Number.isFinite(maxTags) ? allOrdered.slice(0, maxTags) : allOrdered;
  const keptLower = new Set(keptByCount.map((t) => t.toLowerCase()));

  let workingBase = base;
  if (inlineTags.length > keptByCount.length) {
    workingBase = stripExcessInlineHashtags(base, keptLower);
  }

  const keptExtra = extraTags.filter((t) => keptLower.has(t.toLowerCase()));
  let finalCaption = workingBase;
  let finalKeptExtra = keptExtra;

  if (platform === "tiktok") {
    const maxLen = 2200;
    const fit: string[] = [];
    for (const tag of keptExtra) {
      const candidate = workingBase
        ? `${workingBase}\n\n${[...fit, tag].join(" ")}`
        : [...fit, tag].join(" ");
      if (candidate.length <= maxLen) {
        fit.push(tag);
      } else {
        break;
      }
    }
    finalKeptExtra = fit;
  }

  if (finalKeptExtra.length > 0) {
    finalCaption = workingBase ? `${workingBase}\n\n${finalKeptExtra.join(" ")}` : finalKeptExtra.join(" ");
  }

  const finalTags = extractHashtagsOrdered(finalCaption);
  const finalLower = new Set(finalTags.map((t) => t.toLowerCase()));
  const droppedTags = allOrdered.filter((t) => !finalLower.has(t.toLowerCase()));

  return {
    caption: finalCaption,
    totalHashtags: allOrdered.length,
    usedHashtags: finalTags.length,
    droppedHashtags: droppedTags.length,
    droppedTags,
    keptTags: finalTags
  };
}

export function formatHashtagTrimNote(platform: Platform, info: PlatformCaptionResult): string | null {
  if (info.droppedHashtags <= 0) return null;
  return `${PLATFORM_LABELS[platform]} will use ${info.usedHashtags} of ${info.totalHashtags} hashtags`;
}

/**
 * Ensures `#Shorts` is present in a YouTube description when publishing in
 * Shorts mode without exceeding 15 hashtags or the 5,000-byte YouTube description cap.
 */
export function ensureYouTubeShortHashtag(description: string): string {
  const base = description.trim();
  if (/#shorts?\b/i.test(base)) return base;
  const trimmed = composePlatformCaption(base, [], "youtube", { maxHashtagsOverride: 14 });
  const candidate = trimmed.caption ? `${trimmed.caption}\n\n#Shorts` : "#Shorts";
  return utf8ByteLength(candidate) <= 5000 ? candidate : trimmed.caption;
}

export function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(str).length;
  }
  return Buffer.byteLength(str, "utf8");
}

export function youtubeTagsCharCount(tags: string[]): number {
  // YouTube counts total characters including commas separating tags (and quotes if spaces).
  return tags
    .map((tag) => tag.trim())
    .filter(Boolean)
    .reduce((acc, tag, idx) => {
      const quotedLen = tag.includes(" ") ? tag.length + 2 : tag.length;
      return acc + quotedLen + (idx > 0 ? 1 : 0);
    }, 0);
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let idx = 0;
  let value = bytes;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value.toFixed(idx === 0 ? 0 : value >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function formatDuration(seconds: number | null): string {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.round(seconds));
  const mins = Math.floor(s / 60);
  const rem = s % 60;
  return `${mins}:${rem.toString().padStart(2, "0")}`;
}

export function validateVideoForPlatforms(
  info: VideoProbeInfo,
  probeError?: string | null,
  options?: { probeWarning?: string | null }
): ValidationMap {
  const mk = (): PlatformCompatibility => ({ compatible: true, blockers: [], warnings: [] });
  const result: ValidationMap = {
    youtube: mk(),
    instagram: mk(),
    facebook: mk(),
    tiktok: mk()
  };

  const { durationSec, width, height, fps, videoCodec, audioCodec, sizeBytes, mimeType } = info;
  if (probeError) {
    for (const p of Object.keys(result) as Platform[]) {
      result[p].blockers.push(`Video inspection failed: ${probeError}`);
    }
  } else if (options?.probeWarning) {
    for (const p of Object.keys(result) as Platform[]) {
      result[p].warnings.push(options.probeWarning);
    }
  }
  const missingFields: string[] = [];
  if (durationSec == null) missingFields.push("duration");
  if (width == null || height == null) missingFields.push("resolution");
  if (!videoCodec) missingFields.push("video codec");
  if (missingFields.length > 0 && !probeError) {
    for (const p of Object.keys(result) as Platform[]) {
      result[p].blockers.push(
        `Video metadata incomplete (missing ${missingFields.join(", ")}). Re-upload or inspect before publishing.`
      );
    }
  }
  const vCodec = (videoCodec ?? "").toLowerCase();
  const aCodec = (audioCodec ?? "").toLowerCase();
  const isVerticalOrSquare = width && height ? height >= width : true;
  const aspect = width && height && height > 0 ? width / height : null;

  // Common warnings for non-ideal container/codec
  const isMp4 = mimeType.includes("mp4") || mimeType.includes("quicktime") || mimeType.includes("mov");
  if (!isMp4) {
    for (const p of ["instagram", "facebook", "tiktok"] as Platform[]) {
      result[p].warnings.push(`Container "${mimeType}" may be rejected. Prefer MP4.`);
    }
  }
  if (vCodec && !["h264", "hevc", "h265"].includes(vCodec)) {
    result.instagram.blockers.push(`Video codec "${vCodec}" is unsupported for IG Reels. Use H.264.`);
    result.facebook.blockers.push(`Video codec "${vCodec}" is unsupported for FB Reels. Use H.264.`);
    result.tiktok.blockers.push(`Video codec "${vCodec}" is unsupported by TikTok. Use H.264.`);
    result.youtube.warnings.push(`Video codec "${vCodec}" works on YouTube, though H.264 is recommended.`);
  }
  if (aCodec && aCodec !== "aac") {
    result.instagram.warnings.push(`Audio codec "${aCodec}" may fail on IG Reels; AAC is recommended.`);
    result.facebook.warnings.push(`Audio codec "${aCodec}" may fail on FB Reels; AAC is recommended.`);
  }

  // Size checks
  if (sizeBytes > 300 * 1024 * 1024) {
    result.instagram.blockers.push(`File size (${formatBytes(sizeBytes)}) exceeds Instagram Reels 300 MB limit.`);
    result.facebook.warnings.push(`File size (${formatBytes(sizeBytes)}) is above the safe 300 MB target for FB Reels.`);
  }
  if (sizeBytes > 4 * 1024 * 1024 * 1024) {
    result.tiktok.blockers.push(`File size (${formatBytes(sizeBytes)}) exceeds TikTok 4 GB limit.`);
  }

  // Duration checks
  if (durationSec != null) {
    if (durationSec < 3) {
      result.instagram.blockers.push(`Duration (${durationSec.toFixed(1)}s) is under Instagram Reels 3 s minimum.`);
      result.facebook.blockers.push(`Duration (${durationSec.toFixed(1)}s) is under Facebook Reels 3 s minimum.`);
      result.tiktok.blockers.push(`Duration (${durationSec.toFixed(1)}s) is under TikTok 3 s minimum.`);
    }
    if (durationSec > 90) {
      result.facebook.blockers.push(`Duration (${durationSec.toFixed(1)}s) exceeds Facebook Page Reels 90 s limit.`);
      result.instagram.warnings.push(
        `Duration (${durationSec.toFixed(1)}s) is over 90 s. Meta accepts up to 15 min via API, but placement in the Reels tab may be limited.`
      );
    }
    if (durationSec > 15 * 60) {
      result.instagram.blockers.push(`Duration (${durationSec.toFixed(1)}s) exceeds Instagram Reels API 15 min maximum.`);
    }
    if (durationSec > 180 && isVerticalOrSquare) {
      result.youtube.warnings.push(`Vertical video over 3 min uploads as a regular YouTube video, not a Short.`);
    }
    if (durationSec > 600) {
      result.tiktok.warnings.push(`TikTok API video duration over 10 min may be rejected depending on account tier.`);
    }
  }

  // FPS checks
  if (fps != null) {
    if (fps < 23 || fps > 60) {
      result.instagram.blockers.push(`Frame rate (${fps} fps) must be between 23 and 60 fps for IG Reels.`);
      result.tiktok.blockers.push(`Frame rate (${fps} fps) must be between 23 and 60 fps for TikTok.`);
    }
    if (fps < 24 || fps > 60) {
      result.facebook.blockers.push(`Frame rate (${fps} fps) must be between 24 and 60 fps for FB Reels.`);
    }
  } else {
    result.instagram.warnings.push("Frame rate (FPS) could not be determined. Verify video is 23–60 fps for IG Reels.");
    result.facebook.warnings.push("Frame rate (FPS) could not be determined. Verify video is 24–60 fps for FB Reels.");
    result.tiktok.warnings.push("Frame rate (FPS) could not be determined. Verify video is 23–60 fps for TikTok.");
  }

  // Resolution / aspect checks
  if (width && height) {
    if (width < 540 || height < 960) {
      if (height >= width) {
        result.facebook.warnings.push(`Resolution ${width}x${height} is below FB Reels recommended minimum (540x960).`);
      }
    }
    if (width < 360 || height < 360 || width > 4096 || height > 4096) {
      result.tiktok.blockers.push(`Resolution ${width}x${height} is outside TikTok's 360–4096 px bounds.`);
    }
    if (aspect != null && aspect > 1.01) {
      result.facebook.warnings.push(`Aspect ratio is landscape (${width}x${height}). Facebook Reels strongly prefer 9:16.`);
      result.instagram.warnings.push(`Aspect ratio is landscape (${width}x${height}). IG Reels look best in 9:16.`);
      result.youtube.warnings.push(`Landscape video will upload as standard YouTube video (not Shorts).`);
    }
  }

  for (const p of Object.keys(result) as Platform[]) {
    result[p].compatible = result[p].blockers.length === 0;
  }

  return result;
}

export interface MetadataValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export function validateInstagramUsername(raw: string): {
  valid: boolean;
  normalized: string;
  error?: string;
} {
  const normalized = raw.trim().replace(/^@/, "");
  if (!normalized) {
    return { valid: false, normalized: "", error: "Instagram username cannot be empty." };
  }
  if (normalized.length > 30) {
    return {
      valid: false,
      normalized,
      error: `Instagram username "@${normalized.slice(0, 20)}…" exceeds 30 characters.`
    };
  }
  if (!/^[A-Za-z0-9._]+$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: `Instagram username "@${normalized}" may only contain letters, numbers, dots, and underscores.`
    };
  }
  if (normalized.startsWith(".") || normalized.endsWith(".") || normalized.includes("..")) {
    return {
      valid: false,
      normalized,
      error: `Instagram username "@${normalized}" cannot start or end with a dot or contain consecutive dots.`
    };
  }
  return { valid: true, normalized };
}

export function extractInstagramMentions(text: string): string[] {
  const mentions: string[] = [];
  const seen = new Set<string>();
  const regex = /(?:^|[\s([{"'])@([^\s@,;!?()[\]{}"']+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const cleaned = match[1].replace(/[:;!?]+$/, "");
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    mentions.push(cleaned);
  }
  return mentions;
}

export function validateYouTubeMetadata(m: YouTubeMetadata): MetadataValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const title = m.title.trim();

  if (!title) errors.push("YouTube title is required.");
  if (title.length > 100) errors.push(`YouTube title is ${title.length}/100 characters.`);
  if (/[<>]/.test(title)) errors.push("YouTube title cannot contain < or > characters.");

  const descBytes = utf8ByteLength(m.description);
  if (descBytes > 5000) errors.push(`YouTube description is ${descBytes}/5000 UTF-8 bytes.`);
  if (/[<>]/.test(m.description)) warnings.push("YouTube description contains < or >, which YouTube may strip.");

  const ytDescTags = extractHashtags(m.description);
  if (ytDescTags.length > PLATFORM_HASHTAG_LIMITS.youtubeHard) {
    warnings.push(
      `YouTube ignores ALL hashtags when a description has more than 60 (found ${ytDescTags.length}). Trim to 15 or fewer.`
    );
  } else if (ytDescTags.length > PLATFORM_HASHTAG_LIMITS.youtube) {
    warnings.push(
      `YouTube description has ${ytDescTags.length} hashtags; keeping 15 or fewer is recommended (first 3 display above the title).`
    );
  }

  const tagChars = youtubeTagsCharCount(m.tags);
  if (tagChars > 500) errors.push(`YouTube tags total ${tagChars}/500 characters.`);

  if (m.publishAt) {
    if (m.privacyStatus !== "private") {
      errors.push("Scheduled YouTube uploads (publishAt) require privacyStatus to be 'private'.");
    }
    const when = Date.parse(m.publishAt);
    if (Number.isNaN(when) || when <= Date.now()) {
      errors.push("YouTube publishAt must be a valid future date/time.");
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function validateInstagramMetadata(m: InstagramMetadata): MetadataValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (m.caption.length > 2200) {
    errors.push(`Instagram caption is ${m.caption.length}/2200 characters.`);
  }
  const tags = extractHashtags(m.caption);
  if (tags.length > 30) {
    errors.push(`Instagram API allows at most 30 hashtags (found ${tags.length}).`);
  } else if (tags.length > 5) {
    warnings.push(
      `Instagram app limits Reels to 5 hashtags (found ${tags.length}). Consider trimming to 5.`
    );
  }
  if (m.collaborators.length > 3) {
    errors.push(`Instagram allows at most 3 collaborators (found ${m.collaborators.length}).`);
  }

  let hasHandles = false;
  for (const rawCollab of m.collaborators) {
    hasHandles = true;
    const check = validateInstagramUsername(rawCollab);
    if (!check.valid && check.error) {
      errors.push(`Collaborator: ${check.error}`);
    }
  }
  for (const rawTag of m.userTags) {
    hasHandles = true;
    const check = validateInstagramUsername(rawTag);
    if (!check.valid && check.error) {
      errors.push(`User tag: ${check.error}`);
    }
  }
  for (const mention of extractInstagramMentions(m.caption)) {
    hasHandles = true;
    const check = validateInstagramUsername(mention);
    if (!check.valid && check.error) {
      errors.push(`Caption mention: ${check.error}`);
    }
  }
  if (hasHandles) {
    warnings.push(
      "Private or nonexistent Instagram accounts in mentions, tags, or collaborators can still cause Meta to reject the Reel."
    );
  }

  if (m.paidPromotionNote) {
    warnings.push(
      "Instagram Content Publishing API does not expose a paid-partnership toggle yet. Add the label in the Instagram app after publishing if required."
    );
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function validateFacebookMetadata(m: FacebookMetadata): MetadataValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (m.title.length > 255) {
    errors.push(`Facebook Reel title is ${m.title.length}/255 characters.`);
  }
  if (m.description.length > 2200) {
    warnings.push(`Facebook Reel description is long (${m.description.length} chars).`);
  }
  if (m.videoState === "SCHEDULED") {
    if (!m.scheduledPublishTime) {
      errors.push("Scheduled Facebook Reel requires a scheduled publish time.");
    } else {
      const when = Date.parse(m.scheduledPublishTime);
      const minMs = Date.now() + 10 * 60 * 1000;
      const maxMs = Date.now() + 29 * 24 * 60 * 60 * 1000;
      if (Number.isNaN(when) || when < minMs || when > maxMs) {
        errors.push("Facebook scheduled publish time must be between 10 minutes and 29 days in the future.");
      }
    }
  }
  if (m.paidPromotionNote) {
    warnings.push(
      "Facebook video_reels API does not expose a branded-content toggle. Add the paid partnership tag in Meta Business Suite if required."
    );
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function validateTikTokMetadata(
  m: TikTokMetadata,
  directPostEnabled: boolean
): MetadataValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (m.mode === "direct") {
    if (!directPostEnabled) {
      errors.push("TikTok Direct Post is disabled by server configuration. Use Draft mode instead.");
    } else {
      if (!m.privacyLevel) errors.push("TikTok Direct Post requires selecting a privacy level (no default allowed).");
      if (!m.musicUsageConsent) errors.push("TikTok Direct Post requires accepting the music usage confirmation.");
      if (m.caption.length > 2200) errors.push(`TikTok caption is ${m.caption.length}/2200 characters.`);
    }
  } else {
    warnings.push(
      "Draft mode sends only the video file to your TikTok inbox. You'll finish caption, AI label, disclosure, and privacy in the TikTok app."
    );
  }

  return { valid: errors.length === 0, errors, warnings };
}

export function checkTokenExpiryForSchedule(params: {
  platform: Platform;
  accountName?: string;
  expiresAt: string | null;
  refreshExpiresAt: string | null;
  scheduledFor: string | null;
}): { ok: boolean; blocker?: string } {
  if (!params.scheduledFor) return { ok: true };
  const scheduledMs = Date.parse(params.scheduledFor);
  if (Number.isNaN(scheduledMs)) return { ok: true };

  const label = params.accountName
    ? `${PLATFORM_LABELS[params.platform]} (${params.accountName})`
    : PLATFORM_LABELS[params.platform];

  // Facebook Page tokens and Instagram Unified Login tokens have no refresh flow in Relay.
  if (params.platform === "facebook" || params.platform === "instagram") {
    if (params.expiresAt) {
      const expMs = Date.parse(params.expiresAt);
      if (Number.isFinite(expMs) && expMs <= scheduledMs) {
        return {
          ok: false,
          blocker: `${label} token expires (${new Date(expMs).toLocaleString()}) before the scheduled time (${new Date(scheduledMs).toLocaleString()}). Reconnect in Connections before scheduling.`
        };
      }
    }
    return { ok: true };
  }

  // YouTube and TikTok auto-refresh access tokens as long as refreshExpiresAt hasn't passed.
  if (params.refreshExpiresAt) {
    const refreshExpMs = Date.parse(params.refreshExpiresAt);
    if (Number.isFinite(refreshExpMs) && refreshExpMs <= scheduledMs) {
      return {
        ok: false,
        blocker: `${label} refresh token expires (${new Date(refreshExpMs).toLocaleString()}) before the scheduled time (${new Date(scheduledMs).toLocaleString()}). Reconnect in Connections before scheduling.`
      };
    }
  }
  return { ok: true };
}

export interface ProviderFailureSummary {
  category:
    | "quota"
    | "auth"
    | "copyright"
    | "restricted"
    | "media_fetch"
    | "invalid_mention"
    | "timeout"
    | "needs_check"
    | "generic";
  summary: string;
}

export function formatProviderFailureReason(
  errorCode: string | null | undefined,
  errorMessage: string | null | undefined,
  status?: string | null
): ProviderFailureSummary {
  const code = (errorCode ?? "").toUpperCase();
  const baseCode = code.split("/")[0];
  const subCode = code.includes("/") ? code.split("/")[1] : "";
  const msg = (errorMessage ?? "").toLowerCase();

  // Always check needs_check FIRST so uncertain posts never instruct blind retry/repost
  if (status === "needs_check") {
    return {
      category: "needs_check",
      summary:
        "Status could not be confirmed — this post may already be live. Check the platform directly and mark it resolved before retrying."
    };
  }

  // Token expired / revoked
  if (
    code.includes("AUTH") ||
    code.includes("TOKEN") ||
    code === "NEEDS_RECONNECT" ||
    baseCode === "190" ||
    code.includes("INVALID_GRANT") ||
    code.includes("ACCESS_TOKEN_INVALID") ||
    code === "HTTP_401" ||
    msg.includes("token has expired") ||
    msg.includes("session has expired") ||
    msg.includes("invalid oauth access token") ||
    msg.includes("revoked")
  ) {
    return {
      category: "auth",
      summary: "Account connection expired or was revoked. Reconnect this account in Connections and retry."
    };
  }

  // Quota / publishing limit reached
  if (
    subCode === "2207042" ||
    baseCode === "9" ||
    baseCode === "4" ||
    baseCode === "17" ||
    baseCode === "32" ||
    baseCode === "613" ||
    code.includes("RATE") ||
    code.includes("QUOTA") ||
    code === "IG_PUBLISHING_LIMIT_REACHED" ||
    code === "HTTP_429" ||
    msg.includes("publishing limit") ||
    msg.includes("quota exceeded") ||
    msg.includes("rate limit") ||
    msg.includes("too many requests") ||
    msg.includes("uploadlimitexceeded")
  ) {
    return {
      category: "quota",
      summary: "Platform publishing quota or rate limit reached. Wait for the limit window to reset and retry."
    };
  }

  // Media fetch failure (B2 / presigned URL / Meta download)
  if (
    code === "STORAGE_MEDIA_UNREACHABLE" ||
    subCode === "2207026" ||
    subCode === "2207006" ||
    subCode === "2207052" ||
    msg.includes("could not fetch") ||
    msg.includes("failed to download") ||
    msg.includes("media uri") ||
    msg.includes("video url") ||
    msg.includes("file_url") ||
    msg.includes("unreachable")
  ) {
    return {
      category: "media_fetch",
      summary: "Could not read the video file from storage (Backblaze B2) when sending to the platform. Check the file exists and retry."
    };
  }

  // Copyright / music block
  if (
    subCode === "2207050" ||
    code.includes("COPYRIGHT") ||
    msg.includes("copyright") ||
    msg.includes("music rights") ||
    msg.includes("blocked audio") ||
    msg.includes("audio track") ||
    msg.includes("licensed music")
  ) {
    return {
      category: "copyright",
      summary: "Blocked due to a copyright or licensed music claim. Replace or mute the restricted audio and re-upload."
    };
  }

  // Invalid mention / collaborator / user tag
  if (
    code.includes("COLLABORATOR") ||
    code.includes("MENTION") ||
    msg.includes("collaborator") ||
    msg.includes("user_tag") ||
    msg.includes("invalid username") ||
    msg.includes("cannot invite") ||
    msg.includes("private account") ||
    msg.includes("mention")
  ) {
    return {
      category: "invalid_mention",
      summary: "A tagged username, mention, or collaborator is invalid, private, or cannot be invited. Edit the caption/collaborators and retry."
    };
  }

  // Account restricted / policy block
  if (
    baseCode === "368" ||
    baseCode === "200" ||
    baseCode === "10" ||
    code.includes("RESTRICTED") ||
    code.includes("PERMISSION") ||
    msg.includes("restricted") ||
    msg.includes("temporarily blocked") ||
    msg.includes("community guidelines") ||
    msg.includes("suspended") ||
    msg.includes("account is disabled") ||
    msg.includes("not permitted") ||
    msg.includes("permission")
  ) {
    return {
      category: "restricted",
      summary: "Account is restricted or missing permission to publish this content. Check the account status in the platform app or Meta Business Suite."
    };
  }

  // Timeout / network
  if (
    code.includes("TIMEOUT") ||
    code.includes("NETWORK") ||
    msg.includes("timed out") ||
    msg.includes("fetch failed")
  ) {
    return {
      category: "timeout",
      summary: "The platform took too long to respond. Check the destination account before retrying to avoid duplicate posts."
    };
  }

  if (status === "needs_check") {
    return {
      category: "needs_check",
      summary: "Outcome is uncertain — check the platform before retrying to avoid duplicate posts."
    };
  }

  return {
    category: "generic",
    summary: "Publishing failed on this platform. Review the technical details below before retrying."
  };
}

export const PLATFORM_LABELS: Record<Platform, string> = {
  youtube: "YouTube",
  instagram: "Instagram",
  facebook: "Facebook Page",
  tiktok: "TikTok"
};

export interface AccountDisplayInput {
  platform?: Platform | null;
  name?: string | null;
  username?: string | null;
}

/**
 * Normalizes a platform handle with leading "@" for handle-based platforms
 * (YouTube, Instagram, TikTok). For Facebook Pages, `username` holds the Page
 * category (not an @handle), so it is returned without "@" when used as metadata.
 */
export function formatAccountHandle(
  username: string | null | undefined,
  platform?: Platform | null
): string | null {
  const raw = (username ?? "").trim();
  if (!raw) return null;
  if (platform === "facebook") return null;
  return raw.startsWith("@") ? raw : `@${raw}`;
}

/**
 * Builds consistent primary/secondary labels so multiple accounts on the same
 * platform are immediately identifiable by handle + name without duplicating
 * identical strings (e.g. `@studio` vs `Studio`).
 */
export function formatAccountDisplay(acc: AccountDisplayInput): {
  primary: string;
  secondary: string | null;
  handle: string | null;
} {
  const name = (acc.name ?? "").trim();
  const rawUsername = (acc.username ?? "").trim();
  const handle = formatAccountHandle(rawUsername, acc.platform);

  if (handle) {
    const cleanHandle = handle.slice(1).toLowerCase();
    const cleanName = name.replace(/^@/, "").trim().toLowerCase();
    const distinctName = name && cleanName !== cleanHandle ? name : null;
    return {
      primary: handle,
      secondary: distinctName,
      handle
    };
  }

  if (acc.platform === "facebook") {
    return {
      primary: name || "Facebook Page",
      secondary: rawUsername && rawUsername.toLowerCase() !== name.toLowerCase() ? rawUsername : null,
      handle: null
    };
  }

  const fallback = name || (acc.platform ? PLATFORM_LABELS[acc.platform] : "Account");
  return {
    primary: fallback,
    secondary: null,
    handle: null
  };
}

/**
 * Single-line label suitable for toasts, notifications, logs, and modal headers.
 * Example: "@myhandle (My Channel)" or "My Page" or "YouTube".
 */
export function formatAccountCompactLabel(acc: AccountDisplayInput): string {
  const { primary, secondary } = formatAccountDisplay(acc);
  return secondary ? `${primary} (${secondary})` : primary;
}

/**
 * Ultra-compact label for dense pills/chips on mobile cards.
 */
export function formatAccountShortChip(acc: AccountDisplayInput): string {
  const { primary } = formatAccountDisplay(acc);
  return primary;
}

export const YOUTUBE_CATEGORIES = [
  { id: "22", label: "People & Blogs" },
  { id: "24", label: "Entertainment" },
  { id: "27", label: "Education" },
  { id: "28", label: "Science & Technology" },
  { id: "26", label: "Howto & Style" },
  { id: "10", label: "Music" },
  { id: "20", label: "Gaming" },
  { id: "17", label: "Sports" },
  { id: "19", label: "Travel & Events" },
  { id: "1", label: "Film & Animation" },
  { id: "23", label: "Comedy" },
  { id: "25", label: "News & Politics" }
];

export const TIKTOK_DRAFT_CHECKLIST = [
  "Open the inbox notification inside the TikTok mobile app",
  "Paste your copied caption & hashtags",
  "Turn on the AI-generated content label (if applicable)",
  "Set paid/commercial content disclosure (if applicable)",
  "Choose who can watch (privacy) and tap Post"
];

export interface AccountReadinessResult {
  ready: boolean;
  expired: boolean;
  refreshExpired: boolean;
  reason: string | null;
}

/**
 * Single source of truth for account connection readiness across Sidebar,
 * Connections page, and Compose targets.
 */
export function getAccountReadiness(
  acc: {
    platform: Platform;
    status: "connected" | "needs_reconnect";
    expiresAt: string | null;
    refreshExpiresAt: string | null;
    hasRefreshToken?: boolean;
    lastError?: string | null;
  },
  nowMs = Date.now()
): AccountReadinessResult {
  const autoRefreshable =
    (acc.platform === "youtube" || acc.platform === "tiktok") && acc.hasRefreshToken !== false;
  const refreshExpired =
    autoRefreshable &&
    acc.refreshExpiresAt !== null &&
    Date.parse(acc.refreshExpiresAt) <= nowMs;
  const accessExpired =
    !autoRefreshable &&
    acc.expiresAt !== null &&
    Date.parse(acc.expiresAt) <= nowMs;
  const expired = accessExpired || refreshExpired;

  if (acc.status !== "connected") {
    return {
      ready: false,
      expired,
      refreshExpired,
      reason: acc.lastError?.trim() || `${PLATFORM_LABELS[acc.platform]} account needs reconnect.`
    };
  }
  if (refreshExpired) {
    return {
      ready: false,
      expired: true,
      refreshExpired: true,
      reason: `${PLATFORM_LABELS[acc.platform]} refresh token expired. Reconnect in Connections.`
    };
  }
  if (accessExpired) {
    return {
      ready: false,
      expired: true,
      refreshExpired: false,
      reason: `${PLATFORM_LABELS[acc.platform]} access token expired. Reconnect in Connections.`
    };
  }
  return {
    ready: true,
    expired: false,
    refreshExpired: false,
    reason: null
  };
}
