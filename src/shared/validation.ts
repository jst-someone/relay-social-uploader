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

export function extractHashtags(text: string): string[] {
  const matches = text.match(/#[A-Za-z0-9_]+/g) ?? [];
  return Array.from(new Set(matches.map((tag) => tag.toLowerCase())));
}

export function normalizeHashtags(tags: string[]): string[] {
  const cleaned = tags
    .flatMap((t) => t.split(/[\s,]+/))
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => (t.startsWith("#") ? t : `#${t}`).replace(/[^#A-Za-z0-9_]/g, ""))
    .filter((t) => t.length > 1);
  return Array.from(new Set(cleaned));
}

export function composeCaptionWithHashtags(caption: string, hashtags: string[]): string {
  const base = caption.trim();
  const existing = new Set(extractHashtags(base));
  const extra = normalizeHashtags(hashtags).filter((t) => !existing.has(t.toLowerCase()));
  if (extra.length === 0) return base;
  return base ? `${base}\n\n${extra.join(" ")}` : extra.join(" ");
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
  probeError?: string | null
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

export const PLATFORM_LABELS: Record<Platform, string> = {
  youtube: "YouTube",
  instagram: "Instagram",
  facebook: "Facebook Page",
  tiktok: "TikTok"
};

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
