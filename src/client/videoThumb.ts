const VIDEO_EXT_MIME_MAP: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mpeg: "video/mpeg",
  mpg: "video/mpeg",
  "3gp": "video/3gpp",
  mkv: "video/x-matroska"
};

export function inferVideoMime(file: Pick<File, "name" | "type">): string | null {
  if (file.type && file.type.startsWith("video/")) return file.type;
  const ext = file.name.toLowerCase().split(".").pop() ?? "";
  return VIDEO_EXT_MIME_MAP[ext] ?? null;
}

export function deriveCleanVideoTitle(filename: string): string {
  return filename
    .replace(/\.[^.]+$/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 95);
}

/**
 * Returns true for numeric-only camera/MediaStore IDs such as Android Photo Picker's
 * "1000012345.mp4" or 13-digit epoch timestamps like "1766987654321.mp4".
 * Shorter numbers and 8-digit dates (e.g. "20261229.mp4", "1234.mp4") are treated as normal names.
 */
export function isNumericOnlyFilename(filename: string): boolean {
  const base = filename.replace(/\.[^.]+$/, "").trim();
  return /^\d{9,}$/.test(base);
}

export interface LocalVideoProbeResult {
  durationSec: number | null;
  width: number | null;
  height: number | null;
}

export async function readLocalVideoMetadataAndThumb(
  file: File,
  options?: { captureThumb?: boolean; maxWidth?: number; timeoutMs?: number }
): Promise<{ probe?: LocalVideoProbeResult; thumbBlob: Blob | null }> {
  const captureThumb = options?.captureThumb ?? true;
  const maxWidth = options?.maxWidth ?? 720;
  const timeoutMs = options?.timeoutMs ?? 6000;

  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const vid = document.createElement("video");
    vid.muted = true;
    vid.playsInline = true;
    vid.preload = "metadata";
    let settled = false;
    let probe: LocalVideoProbeResult | undefined;

    const finish = (thumbBlob: Blob | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      vid.onloadedmetadata = null;
      vid.onseeked = null;
      vid.onloadeddata = null;
      vid.onerror = null;
      vid.removeAttribute("src");
      vid.load();
      URL.revokeObjectURL(url);
      resolve({ probe, thumbBlob });
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    const captureCurrentFrame = () => {
      try {
        const vw = vid.videoWidth;
        const vh = vid.videoHeight;
        if (!vw || !vh) {
          finish(null);
          return;
        }
        const scale = vw > maxWidth ? maxWidth / vw : 1;
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(vw * scale));
        canvas.height = Math.max(1, Math.round(vh * scale));
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          finish(null);
          return;
        }
        ctx.drawImage(vid, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (blob) => finish(blob && blob.size > 0 ? blob : null),
          "image/jpeg",
          0.8
        );
      } catch {
        finish(null);
      }
    };

    vid.onloadedmetadata = () => {
      const rawDur = Number.isFinite(vid.duration) && vid.duration > 0 && vid.duration <= 86_400
        ? Number(vid.duration.toFixed(2))
        : null;
      const rawW = Number.isFinite(vid.videoWidth) && vid.videoWidth > 0 && vid.videoWidth <= 16_384
        ? Math.round(vid.videoWidth)
        : null;
      const rawH = Number.isFinite(vid.videoHeight) && vid.videoHeight > 0 && vid.videoHeight <= 16_384
        ? Math.round(vid.videoHeight)
        : null;
      probe = {
        durationSec: rawDur,
        width: rawW,
        height: rawH
      };
      if (!captureThumb) {
        finish(null);
        return;
      }
      const duration = Number.isFinite(vid.duration) && vid.duration > 0 ? vid.duration : 0;
      const targetTime = duration > 0 ? Math.min(1, Math.max(0.1, duration * 0.2)) : 0;
      if (targetTime <= 0) {
        vid.onloadeddata = captureCurrentFrame;
        return;
      }
      vid.onseeked = captureCurrentFrame;
      try {
        vid.currentTime = targetTime;
      } catch {
        vid.onloadeddata = captureCurrentFrame;
      }
    };

    vid.onerror = () => finish(null);
    vid.src = url;
  });
}

export async function uploadVideoThumbnailBlob(
  videoId: string,
  thumbBlob: Blob,
  deps: {
    requestCoverUpload: (
      videoId: string,
      contentType: string
    ) => Promise<{ coverKey: string; coverToken: string; uploadUrl: string }>;
    confirmCoverUpload: (
      videoId: string,
      coverKey: string,
      coverToken: string
    ) => Promise<{ ok: boolean; coverKey: string; sizeBytes: number }>;
  },
  timeoutMs = 20_000
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const contentType = "image/jpeg";
    const { coverKey, coverToken, uploadUrl } = await deps.requestCoverUpload(videoId, contentType);
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: thumbBlob,
      signal: controller.signal
    });
    if (!putRes.ok) return null;
    await deps.confirmCoverUpload(videoId, coverKey, coverToken);
    return coverKey;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
