import { spawn } from "node:child_process";
import ffprobeStatic from "ffprobe-static";
import type { VideoProbeInfo } from "../shared/types.js";
import { probeMp4Url } from "./mp4Probe.js";

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: {
    duration?: string;
    size?: string;
    format_name?: string;
  };
}

/**
 * Thrown when the ffprobe subprocess itself cannot complete (e.g. killed by OS
 * SIGKILL/OOM on low-memory Render plans, timed out, or failed to spawn).
 * Distinct from corrupt/non-video container errors so uploads aren't blocked.
 */
export class FfprobeUnavailableError extends Error {
  readonly reason: "signal" | "timeout" | "spawn";
  readonly signal: NodeJS.Signals | null;
  constructor(message: string, reason: "signal" | "timeout" | "spawn", signal: NodeJS.Signals | null = null) {
    super(message);
    this.name = "FfprobeUnavailableError";
    this.reason = reason;
    this.signal = signal;
  }
}

export function describeFfprobeExit(
  code: number | null,
  signal: NodeJS.Signals | null,
  stderrText: string
): Error {
  const trimmed = stderrText.trim();
  if (signal) {
    const hint =
      signal === "SIGKILL"
        ? " (likely out of memory on server)"
        : signal === "SIGSEGV" || signal === "SIGILL"
        ? " (binary incompatible or crashed on server)"
        : "";
    return new FfprobeUnavailableError(
      `ffprobe killed by signal ${signal}${hint}${trimmed ? `: ${trimmed}` : ""}`,
      "signal",
      signal
    );
  }
  if (code === null) {
    return new FfprobeUnavailableError(
      `ffprobe exited without a status code${trimmed ? `: ${trimmed}` : " (process terminated externally)"}`,
      "signal",
      null
    );
  }
  return new Error(trimmed || `ffprobe exited with code ${code}`);
}

function parseFps(rate?: string): number | null {
  if (!rate) return null;
  const parts = rate.split("/");
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      const fps = num / den;
      return fps > 0 && fps < 240 ? Number(fps.toFixed(2)) : null;
    }
  }
  const parsed = Number(rate);
  return Number.isFinite(parsed) && parsed > 0 && parsed < 240 ? Number(parsed.toFixed(2)) : null;
}

/**
 * Probes a remote presigned Backblaze B2 URL directly via ffprobe-static so nothing
 * is written to Render's ephemeral local disk. Uses low-memory flags (-threads 1,
 * bounded probesize/analyzeduration) to avoid OOM SIGKILL on 512 MB instances.
 */
export async function probeVideoUrl(
  url: string,
  sizeBytes: number,
  mimeType: string
): Promise<VideoProbeInfo> {
  const lowerMime = mimeType.toLowerCase();
  const isMp4Like =
    lowerMime.includes("mp4") || lowerMime.includes("quicktime") || lowerMime.includes("m4v");
  if (isMp4Like) {
    try {
      const parsedMp4 = await probeMp4Url(url, sizeBytes, mimeType);
      if (parsedMp4 && parsedMp4.videoCodec && parsedMp4.width && parsedMp4.height && parsedMp4.durationSec != null) {
        return parsedMp4;
      }
    } catch (err) {
      console.warn(
        "[probe] Pure-JS MP4 parser fell back to ffprobe:",
        err instanceof Error ? err.message : err
      );
    }
  }

  const ffprobePath = ffprobeStatic.path;

  const stdout = await new Promise<string>((resolve, reject) => {
    const args = [
      "-v",
      "error",
      "-threads",
      "1",
      "-probesize",
      "5000000",
      "-analyzeduration",
      "5000000",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      "-rw_timeout",
      "20000000", // 20s network timeout in microseconds
      url
    ];

    const proc = spawn(ffprobePath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, MALLOC_ARENA_MAX: "2" }
    });
    const chunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
    const MAX_STDERR_BYTES = 64 * 1024;
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      proc.kill("SIGKILL");
      reject(new FfprobeUnavailableError("ffprobe timed out after 30 seconds.", "timeout", "SIGKILL"));
    }, 30_000);

    proc.stdout.on("data", (d: Buffer) => {
      stdoutBytes += d.byteLength;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        if (!killed) {
          killed = true;
          clearTimeout(timer);
          proc.kill("SIGKILL");
          reject(new Error("ffprobe output exceeded size limit."));
        }
        return;
      }
      chunks.push(d);
    });
    proc.stderr.on("data", (d: Buffer) => {
      if (stderrBytes < MAX_STDERR_BYTES) {
        errChunks.push(d.subarray(0, MAX_STDERR_BYTES - stderrBytes));
        stderrBytes += d.byteLength;
      }
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      if (!killed) {
        reject(new FfprobeUnavailableError(`ffprobe failed to start: ${err.message}`, "spawn", null));
      }
    });
    proc.on("close", (code, signal) => {
      clearTimeout(timer);
      if (killed) return;
      if (code !== 0) {
        const stderrText = Buffer.concat(errChunks).toString("utf8");
        reject(describeFfprobeExit(code, signal, stderrText));
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
  });

  const parsed = JSON.parse(stdout) as FfprobeOutput;
  const videoStream = parsed.streams?.find((s) => s.codec_type === "video") as
    | (FfprobeStream & {
        tags?: { rotate?: string };
        side_data_list?: Array<{ rotation?: number }>;
      })
    | undefined;
  const audioStream = parsed.streams?.find((s) => s.codec_type === "audio");

  const durationRaw = parsed.format?.duration ?? videoStream?.duration;
  const durationSec = durationRaw ? Number(Number(durationRaw).toFixed(3)) : null;

  let width = videoStream?.width ?? null;
  let height = videoStream?.height ?? null;
  const rotateRaw =
    videoStream?.tags?.rotate ??
    videoStream?.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation;
  const rotateDeg = rotateRaw != null ? Math.abs(Number(rotateRaw)) % 180 : 0;
  if (width && height && rotateDeg === 90) {
    [width, height] = [height, width];
  }

  const formatName = (parsed.format?.format_name ?? "").toLowerCase().trim();
  const isKnownVideoContainer =
    Boolean(formatName) &&
    /(mov|mp4|m4a|3gp|3g2|mj2|matroska|webm|mpeg|avi|flv|asf|ogg)/.test(formatName);
  if (!isKnownVideoContainer) {
    throw new Error(`Unsupported or missing container format "${formatName || "empty"}".`);
  }
  const normMime = mimeType.toLowerCase().split(";")[0].trim();
  if (
    (normMime === "video/webm" && !/(webm|matroska)/.test(formatName)) ||
    (normMime === "video/x-matroska" && !/(matroska|webm)/.test(formatName)) ||
    (["video/mp4", "video/quicktime", "video/x-m4v", "video/3gpp"].includes(normMime) &&
      !/(mov|mp4|m4a|3gp|3g2|mj2)/.test(formatName))
  ) {
    throw new Error(
      `Container format "${formatName}" does not match declared MIME type "${normMime}".`
    );
  }

  return {
    durationSec: durationSec && Number.isFinite(durationSec) ? durationSec : null,
    width,
    height,
    fps: parseFps(videoStream?.avg_frame_rate) ?? parseFps(videoStream?.r_frame_rate),
    videoCodec: videoStream?.codec_name ?? null,
    audioCodec: audioStream?.codec_name ?? null,
    sizeBytes,
    mimeType
  };
}
