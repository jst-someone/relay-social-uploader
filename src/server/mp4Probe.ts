import type { VideoProbeInfo } from "../shared/types.js";
import { fetchWithTimeout } from "./http.js";

const MAX_MOOV_BYTES = 16 * 1024 * 1024; // 16 MiB safety cap for moov metadata atom
const MAX_BOX_HOPS = 64;
const RANGE_TIMEOUT_MS = 15_000;

const VIDEO_FOURCC_MAP: Record<string, string> = {
  avc1: "h264",
  avc2: "h264",
  avc3: "h264",
  avc4: "h264",
  hvc1: "hevc",
  hev1: "hevc",
  av01: "av1",
  vp09: "vp9",
  vp08: "vp8",
  mp4v: "mpeg4"
};

const AUDIO_FOURCC_MAP: Record<string, string> = {
  mp4a: "aac",
  opus: "opus",
  mp3: "mp3",
  ".mp3": "mp3",
  "ac-3": "ac3",
  "ec-3": "eac3",
  alac: "alac",
  flac: "flac",
  sowt: "pcm",
  twos: "pcm"
};

interface BoxSlice {
  type: string;
  dataStart: number;
  end: number;
}

function readAscii(buf: Buffer, start: number, len: number): string {
  return buf.subarray(start, start + len).toString("latin1");
}

function readUint64(buf: Buffer, offset: number): number {
  const hi = buf.readUInt32BE(offset);
  const lo = buf.readUInt32BE(offset + 4);
  return hi * 2 ** 32 + lo;
}

function iterateChildBoxes(buf: Buffer, start: number, end: number): BoxSlice[] {
  const out: BoxSlice[] = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos);
    const type = readAscii(buf, pos + 4, 4);
    let headerLen = 8;
    if (size === 1) {
      if (pos + 16 > end) break;
      size = readUint64(buf, pos + 8);
      headerLen = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (!Number.isFinite(size) || size < headerLen || pos + size > end) break;
    out.push({ type, dataStart: pos + headerLen, end: pos + size });
    pos += size;
  }
  return out;
}

function findChild(buf: Buffer, start: number, end: number, targetType: string): BoxSlice | null {
  for (const box of iterateChildBoxes(buf, start, end)) {
    if (box.type === targetType) return box;
  }
  return null;
}

function mapCodec(map: Record<string, string>, fourcc: string): string {
  const exact = map[fourcc];
  if (exact) return exact;
  const lowerTrimmed = fourcc.toLowerCase().trim();
  return map[lowerTrimmed] ?? lowerTrimmed;
}

function parseMvhdDuration(buf: Buffer, box: BoxSlice): number | null {
  const len = box.end - box.dataStart;
  if (len < 20) return null;
  const version = buf.readUInt8(box.dataStart);
  if (version === 0 && len >= 20) {
    const timescale = buf.readUInt32BE(box.dataStart + 12);
    const duration = buf.readUInt32BE(box.dataStart + 16);
    if (timescale > 0 && duration > 0) return Number((duration / timescale).toFixed(3));
  } else if (version === 1 && len >= 32) {
    const timescale = buf.readUInt32BE(box.dataStart + 20);
    const duration = readUint64(buf, box.dataStart + 24);
    if (timescale > 0 && duration > 0) return Number((duration / timescale).toFixed(3));
  }
  return null;
}

function parseMdhdDuration(buf: Buffer, box: BoxSlice): number | null {
  return parseMvhdDuration(buf, box);
}

function parseTkhd(buf: Buffer, box: BoxSlice): { width: number | null; height: number | null; rotated90: boolean } {
  const len = box.end - box.dataStart;
  const version = buf.readUInt8(box.dataStart);
  const matrixOffset = version === 1 ? box.dataStart + 52 : box.dataStart + 40;
  const widthOffset = version === 1 ? box.dataStart + 88 : box.dataStart + 76;
  if (len < (version === 1 ? 96 : 84)) {
    return { width: null, height: null, rotated90: false };
  }
  const a = buf.readInt32BE(matrixOffset) / 65536;
  const b = buf.readInt32BE(matrixOffset + 4) / 65536;
  const rotated90 = Math.abs(a) < 0.1 && Math.abs(b) > 0.9;
  const rawWidth = Math.round(buf.readUInt32BE(widthOffset) / 65536);
  const rawHeight = Math.round(buf.readUInt32BE(widthOffset + 4) / 65536);
  const width = rawWidth > 0 ? (rotated90 ? rawHeight : rawWidth) : null;
  const height = rawHeight > 0 ? (rotated90 ? rawWidth : rawHeight) : null;
  return { width, height, rotated90 };
}

function parseStsdFirstFormat(buf: Buffer, box: BoxSlice): string | null {
  const len = box.end - box.dataStart;
  if (len < 16) return null;
  const entryCount = buf.readUInt32BE(box.dataStart + 4);
  if (entryCount < 1) return null;
  const fmt = readAscii(buf, box.dataStart + 12, 4);
  return fmt.trim() ? fmt : null;
}

function parseSttsSampleCount(buf: Buffer, box: BoxSlice): number | null {
  const len = box.end - box.dataStart;
  if (len < 8) return null;
  const entryCount = buf.readUInt32BE(box.dataStart + 4);
  let totalSamples = 0;
  let pos = box.dataStart + 8;
  for (let i = 0; i < entryCount && pos + 8 <= box.end; i++) {
    totalSamples += buf.readUInt32BE(pos);
    pos += 8;
  }
  return totalSamples > 0 ? totalSamples : null;
}

/**
 * Pure-JS parser for ISO BMFF `moov` box (MP4 / MOV / M4V).
 * Extracts duration, resolution (rotation-aware), video/audio codec, and FPS
 * with zero child processes and tiny memory overhead.
 */
export function parseMp4MoovBuffer(
  moovPayload: Buffer,
  sizeBytes: number,
  mimeType: string
): VideoProbeInfo {
  const end = moovPayload.byteLength;
  const mvhd = findChild(moovPayload, 0, end, "mvhd");
  let durationSec = mvhd ? parseMvhdDuration(moovPayload, mvhd) : null;
  let width: number | null = null;
  let height: number | null = null;
  let fps: number | null = null;
  let videoCodec: string | null = null;
  let audioCodec: string | null = null;

  for (const trak of iterateChildBoxes(moovPayload, 0, end)) {
    if (trak.type !== "trak") continue;
    const mdia = findChild(moovPayload, trak.dataStart, trak.end, "mdia");
    if (!mdia) continue;
    const hdlr = findChild(moovPayload, mdia.dataStart, mdia.end, "hdlr");
    if (!hdlr || hdlr.end - hdlr.dataStart < 12) continue;
    const handler = readAscii(moovPayload, hdlr.dataStart + 8, 4);

    const minf = findChild(moovPayload, mdia.dataStart, mdia.end, "minf");
    const stbl = minf ? findChild(moovPayload, minf.dataStart, minf.end, "stbl") : null;
    const stsd = stbl ? findChild(moovPayload, stbl.dataStart, stbl.end, "stsd") : null;
    const format = stsd ? parseStsdFirstFormat(moovPayload, stsd) : null;

    if (handler === "vide" && !videoCodec) {
      if (format) videoCodec = mapCodec(VIDEO_FOURCC_MAP, format);
      const tkhd = findChild(moovPayload, trak.dataStart, trak.end, "tkhd");
      if (tkhd) {
        const dims = parseTkhd(moovPayload, tkhd);
        width = dims.width;
        height = dims.height;
      }
      const mdhd = findChild(moovPayload, mdia.dataStart, mdia.end, "mdhd");
      const trackDuration = mdhd ? parseMdhdDuration(moovPayload, mdhd) : null;
      if (durationSec == null && trackDuration != null) {
        durationSec = trackDuration;
      }
      const stts = stbl ? findChild(moovPayload, stbl.dataStart, stbl.end, "stts") : null;
      const sampleCount = stts ? parseSttsSampleCount(moovPayload, stts) : null;
      const durForFps = trackDuration ?? durationSec;
      if (sampleCount && durForFps && durForFps > 0) {
        const computed = Number((sampleCount / durForFps).toFixed(2));
        if (computed > 0 && computed < 240) fps = computed;
      }
    } else if (handler === "soun" && !audioCodec) {
      if (format) audioCodec = mapCodec(AUDIO_FOURCC_MAP, format);
    }
  }

  return {
    durationSec: durationSec && Number.isFinite(durationSec) ? durationSec : null,
    width,
    height,
    fps,
    videoCodec,
    audioCodec,
    sizeBytes,
    mimeType
  };
}

async function fetchRange(url: string, start: number, endInclusive: number, fetchFn: typeof fetch): Promise<Buffer> {
  const res = await fetchWithTimeout(
    url,
    {
      method: "GET",
      headers: { Range: `bytes=${start}-${endInclusive}` }
    },
    RANGE_TIMEOUT_MS,
    fetchFn
  );
  if (res.status !== 200 && res.status !== 206) {
    await res.body?.cancel?.().catch(() => undefined);
    throw new Error(`Storage range request failed with HTTP ${res.status}.`);
  }
  const maxAllowed = endInclusive - start + 1;
  if (!res.body || typeof res.body.getReader !== "function") {
    const ab = await res.arrayBuffer();
    return Buffer.from(ab).subarray(0, maxAllowed);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxAllowed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const needed = maxAllowed - total;
      if (value.byteLength >= needed) {
        chunks.push(value.subarray(0, needed));
        total += needed;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c)));
}

/**
 * Probes an MP4/MOV/M4V file straight from a presigned Backblaze B2 GET URL
 * using minimal HTTP byte-range requests (works whether `moov` is at the start
 * or end of the file). Returns null if the file is not an MP4/MOV container or
 * lacks a recognizable `moov` atom.
 */
export async function probeMp4Url(
  url: string,
  sizeBytes: number,
  mimeType: string,
  fetchFn: typeof fetch = fetch
): Promise<VideoProbeInfo | null> {
  if (!Number.isFinite(sizeBytes) || sizeBytes < 16) return null;

  let offset = 0;
  let sawFtyp = false;

  for (let hop = 0; hop < MAX_BOX_HOPS && offset + 8 <= sizeBytes; hop++) {
    const hdrEnd = Math.min(sizeBytes - 1, offset + 15);
    const hdr = await fetchRange(url, offset, hdrEnd, fetchFn);
    if (hdr.byteLength < 8) break;

    let boxSize = hdr.readUInt32BE(0);
    const boxType = readAscii(hdr, 4, 4);
    let headerLen = 8;

    if (boxSize === 1) {
      if (hdr.byteLength < 16) break;
      boxSize = readUint64(hdr, 8);
      headerLen = 16;
    } else if (boxSize === 0) {
      boxSize = sizeBytes - offset;
    }

    if (!Number.isFinite(boxSize) || boxSize < headerLen || offset + boxSize > sizeBytes + 1) {
      break;
    }

    if (boxType === "ftyp") {
      sawFtyp = true;
    } else if (boxType === "moov") {
      const payloadSize = boxSize - headerLen;
      if (payloadSize <= 0 || payloadSize > MAX_MOOV_BYTES) {
        return null;
      }
      const moovStart = offset + headerLen;
      const moovEnd = Math.min(sizeBytes - 1, moovStart + payloadSize - 1);
      const moovBuf = await fetchRange(url, moovStart, moovEnd, fetchFn);
      if (moovBuf.byteLength < 16) return null;
      const info = parseMp4MoovBuffer(moovBuf, sizeBytes, mimeType);
      if (info.videoCodec || (info.width && info.height)) {
        return info;
      }
      return null;
    } else if (hop === 0 && !sawFtyp && boxType !== "mdat" && boxType !== "free" && boxType !== "wide" && boxType !== "skip") {
      return null;
    }

    offset += boxSize;
  }

  return null;
}
