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

function parseTkdFlagsAndDims(
  buf: Buffer,
  box: BoxSlice
): { width: number | null; height: number | null; rotated90: boolean; enabled: boolean } {
  const len = box.end - box.dataStart;
  if (len < 4) return { width: null, height: null, rotated90: false, enabled: true };
  const version = buf.readUInt8(box.dataStart);
  const flags =
    (buf.readUInt8(box.dataStart + 1) << 16) |
    (buf.readUInt8(box.dataStart + 2) << 8) |
    buf.readUInt8(box.dataStart + 3);
  const enabled = (flags & 0x1) !== 0;
  const matrixOffset = version === 1 ? box.dataStart + 52 : box.dataStart + 40;
  const widthOffset = version === 1 ? box.dataStart + 88 : box.dataStart + 76;
  if (len < (version === 1 ? 96 : 84)) {
    return { width: null, height: null, rotated90: false, enabled };
  }
  const a = buf.readInt32BE(matrixOffset) / 65536;
  const b = buf.readInt32BE(matrixOffset + 4) / 65536;
  const rotated90 = Math.abs(a) < 0.1 && Math.abs(b) > 0.9;
  const rawWidth = Math.round(buf.readUInt32BE(widthOffset) / 65536);
  const rawHeight = Math.round(buf.readUInt32BE(widthOffset + 4) / 65536);
  const width = rawWidth > 0 ? (rotated90 ? rawHeight : rawWidth) : null;
  const height = rawHeight > 0 ? (rotated90 ? rawWidth : rawHeight) : null;
  return { width, height, rotated90, enabled };
}

function readDescrLength(buf: Buffer, pos: number, end: number): { len: number; next: number } | null {
  let len = 0;
  let i = 0;
  while (i < 4 && pos + i < end) {
    const b = buf.readUInt8(pos + i);
    len = (len << 7) | (b & 0x7f);
    i++;
    if ((b & 0x80) === 0) return { len, next: pos + i };
  }
  return null;
}

/**
 * Inspects an `esds` box inside an `mp4a` audio sample entry to determine the
 * real audio codec via DecoderConfigDescriptor.objectTypeIndication (so MP3 in
 * MP4 isn't misreported as AAC).
 */
function parseMp4aEsdsCodec(buf: Buffer, stsd: BoxSlice): string | null {
  const len = stsd.end - stsd.dataStart;
  if (len < 16) return null;
  const entryStart = stsd.dataStart + 8;
  const entries = iterateChildBoxes(buf, entryStart, stsd.end);
  const mp4a = entries.find((e) => e.type === "mp4a");
  if (!mp4a) return null;
  // AudioSampleEntry header is 28 bytes after the 8-byte box header (version 0),
  // 44 bytes (version 1), or 64 bytes (version 2)
  if (mp4a.end - mp4a.dataStart < 28) return null;
  const audioVersion = buf.readUInt16BE(mp4a.dataStart + 8);
  const childStart =
    audioVersion === 2
      ? mp4a.dataStart + 64
      : audioVersion === 1
      ? mp4a.dataStart + 44
      : mp4a.dataStart + 28;
  let esds = findChild(buf, childStart, mp4a.end, "esds");
  if (!esds) {
    // Some muxers place esds inside a nested wave box (QuickTime)
    const wave = findChild(buf, childStart, mp4a.end, "wave");
    if (wave) esds = findChild(buf, wave.dataStart, wave.end, "esds");
  }
  if (!esds || esds.end - esds.dataStart < 8) return "aac";

  // FullBox: 4 bytes version/flags, then ES_Descriptor (tag 0x03)
  let p = esds.dataStart + 4;
  if (buf.readUInt8(p) !== 0x03) return "aac";
  const esLen = readDescrLength(buf, p + 1, esds.end);
  if (!esLen) return "aac";
  p = esLen.next;
  if (p + 3 > esds.end) return "aac";
  const esFlags = buf.readUInt8(p + 2);
  p += 3;
  if (esFlags & 0x80) p += 2; // dependsOn_ES_ID
  if (esFlags & 0x40) {
    if (p >= esds.end) return "aac";
    p += 1 + buf.readUInt8(p); // URLlength + URL
  }
  if (esFlags & 0x20) p += 2; // OCR_ES_Id
  if (p >= esds.end || buf.readUInt8(p) !== 0x04) return "aac"; // DecoderConfigDescriptor
  const decLen = readDescrLength(buf, p + 1, esds.end);
  if (!decLen || decLen.next >= esds.end) return "aac";
  const oti = buf.readUInt8(decLen.next);
  if (oti === 0x6b || oti === 0x69) return "mp3";
  if (oti === 0x40 || oti === 0x66 || oti === 0x67 || oti === 0x68) return "aac";
  if (oti === 0xa5) return "ac3";
  if (oti === 0xa6) return "eac3";
  if (oti === 0xad) return "opus";
  return `mp4a(0x${oti.toString(16)})`;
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
 * Extracts duration, resolution (rotation-aware), video/audio codec (including
 * esds inspection for mp4a), and FPS with zero child processes.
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
  let selectedVideoScore = -1;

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

    if (handler === "vide") {
      const tkhd = findChild(moovPayload, trak.dataStart, trak.end, "tkhd");
      const dims = tkhd
        ? parseTkdFlagsAndDims(moovPayload, tkhd)
        : { width: null, height: null, rotated90: false, enabled: true };
      const stts = stbl ? findChild(moovPayload, stbl.dataStart, stbl.end, "stts") : null;
      const sampleCount = stts ? parseSttsSampleCount(moovPayload, stts) : null;
      const lowerFmt = (format ?? "").toLowerCase().trim();
      const isCoverArt = lowerFmt === "mjpeg" || lowerFmt === "jpeg" || lowerFmt === "png " || sampleCount === 1;
      // Prefer enabled multi-sample video tracks over disabled or single-frame cover art tracks
      const score = (dims.enabled ? 10 : 0) + (isCoverArt ? 0 : 100) + (dims.width && dims.height ? 5 : 0);
      if (score > selectedVideoScore) {
        selectedVideoScore = score;
        videoCodec = format ? mapCodec(VIDEO_FOURCC_MAP, format) : null;
        width = dims.width;
        height = dims.height;
        const mdhd = findChild(moovPayload, mdia.dataStart, mdia.end, "mdhd");
        const trackDuration = mdhd ? parseMdhdDuration(moovPayload, mdhd) : null;
        if (trackDuration != null && (durationSec == null || durationSec <= 0 || (!isCoverArt && trackDuration > 0))) {
          durationSec = trackDuration;
        }
        const durForFps = trackDuration ?? durationSec;
        fps =
          sampleCount && durForFps && durForFps > 0
            ? Number((sampleCount / durForFps).toFixed(2))
            : null;
      }
    } else if (handler === "soun" && !audioCodec) {
      if (format === "mp4a" && stsd) {
        audioCodec = parseMp4aEsdsCodec(moovPayload, stsd) ?? "aac";
      } else if (format) {
        audioCodec = mapCodec(AUDIO_FOURCC_MAP, format);
      }
    }
  }

  return {
    durationSec: durationSec && Number.isFinite(durationSec) && durationSec > 0 ? durationSec : null,
    width,
    height,
    fps: fps && Number.isFinite(fps) && fps > 0 ? fps : null,
    videoCodec,
    audioCodec,
    sizeBytes,
    mimeType
  };
}

async function readWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Range body read timed out after ${timeoutMs}ms.`)), timeoutMs);
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
  // On 206 Partial Content, verify Content-Range matches the requested start byte
  if (res.status === 206) {
    const cr = res.headers?.get?.("content-range") ?? "";
    const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(cr.trim());
    if (!m || Number(m[1]) !== start) {
      await res.body?.cancel?.().catch(() => undefined);
      throw new Error(`Storage returned mismatched Content-Range "${cr}" for start byte ${start}.`);
    }
  } else if (start > 0) {
    // 200 OK means server ignored Range and returned from byte 0; refuse to read wrong boxes unless small enough
    await res.body?.cancel?.().catch(() => undefined);
    throw new Error(`Storage ignored HTTP Range header (returned 200 OK for offset ${start}).`);
  }

  if (!res.body || typeof res.body.getReader !== "function") {
    const ab = await readWithTimeout(res.arrayBuffer(), RANGE_TIMEOUT_MS);
    return Buffer.from(ab).subarray(0, maxAllowed);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxAllowed) {
      const { done, value } = await readWithTimeout(reader.read(), RANGE_TIMEOUT_MS);
      if (done) break;
      if (!value) continue;
      const needed = maxAllowed - total;
      if (value.byteLength >= needed) {
        chunks.push(value.subarray(0, needed));
        total += needed;
        await readWithTimeout(reader.cancel().catch(() => undefined), 2_000).catch(() => undefined);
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
