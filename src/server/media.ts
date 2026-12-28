import { spawn } from "node:child_process";
import ffprobeStatic from "ffprobe-static";
import type { VideoProbeInfo } from "../shared/types.js";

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
 * Probes a remote presigned R2 URL directly via ffprobe-static so nothing
 * is written to Render's ephemeral local disk.
 */
export async function probeVideoUrl(
  url: string,
  sizeBytes: number,
  mimeType: string
): Promise<VideoProbeInfo> {
  const ffprobePath = ffprobeStatic.path;

  const stdout = await new Promise<string>((resolve, reject) => {
    const args = [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      "-rw_timeout",
      "20000000", // 20s network timeout in microseconds
      url
    ];

    const proc = spawn(ffprobePath, args, { stdio: ["ignore", "pipe", "pipe"] });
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
      reject(new Error("ffprobe timed out after 30 seconds."));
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
      if (!killed) reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (killed) return;
      if (code !== 0) {
        const stderrText = Buffer.concat(errChunks).toString("utf8").trim();
        reject(new Error(stderrText || `ffprobe exited with code ${code}`));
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

  const formatName = (parsed.format?.format_name ?? "").toLowerCase();
  const isKnownVideoContainer =
    !formatName ||
    /(mov|mp4|m4a|3gp|3g2|mj2|matroska|webm|mpeg|avi|flv|asf|ogg)/.test(formatName);
  if (!isKnownVideoContainer) {
    throw new Error(`Unsupported or non-video container format "${formatName}".`);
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
