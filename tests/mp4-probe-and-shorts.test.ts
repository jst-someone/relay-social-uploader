import test from "node:test";
import assert from "node:assert/strict";
import { parseMp4MoovBuffer } from "../src/server/mp4Probe.js";
import { ensureYouTubeShortHashtag } from "../src/shared/validation.js";

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.byteLength, 0);
  header.write(type, 4, 4, "latin1");
  return Buffer.concat([header, payload]);
}

function buildSyntheticMoov(options: {
  durationSec: number;
  width: number;
  height: number;
  rotated90?: boolean;
  videoFourcc: string;
  audioFourcc?: string;
  frameCount: number;
}): Buffer {
  const timescale = 1000;
  const durationUnits = Math.round(options.durationSec * timescale);

  // mvhd v0 (100 bytes)
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt8(0, 0);
  mvhdPayload.writeUInt32BE(timescale, 12);
  mvhdPayload.writeUInt32BE(durationUnits, 16);

  // tkhd v0 (84 bytes)
  const tkhdPayload = Buffer.alloc(84);
  tkhdPayload.writeUInt8(0, 0);
  if (options.rotated90) {
    // a=0, b=1, c=-1, d=0
    tkhdPayload.writeInt32BE(0, 40);
    tkhdPayload.writeInt32BE(65536, 44);
    tkhdPayload.writeInt32BE(-65536, 52);
    tkhdPayload.writeInt32BE(0, 56);
  } else {
    tkhdPayload.writeInt32BE(65536, 40);
    tkhdPayload.writeInt32BE(65536, 56);
  }
  tkhdPayload.writeUInt32BE(options.width * 65536, 76);
  tkhdPayload.writeUInt32BE(options.height * 65536, 80);

  // Video mdia
  const mdhdPayload = Buffer.alloc(24);
  mdhdPayload.writeUInt8(0, 0);
  mdhdPayload.writeUInt32BE(timescale, 12);
  mdhdPayload.writeUInt32BE(durationUnits, 16);

  const videHdlr = Buffer.alloc(24);
  videHdlr.write("vide", 8, 4, "latin1");

  const stsdVideo = Buffer.alloc(24);
  stsdVideo.writeUInt32BE(1, 4); // entryCount
  stsdVideo.writeUInt32BE(16, 8); // entry size
  stsdVideo.write(options.videoFourcc, 12, 4, "latin1");

  const sttsVideo = Buffer.alloc(16);
  sttsVideo.writeUInt32BE(1, 4); // entryCount
  sttsVideo.writeUInt32BE(options.frameCount, 8);
  sttsVideo.writeUInt32BE(Math.round(durationUnits / options.frameCount), 12);

  const videoTrak = box(
    "trak",
    Buffer.concat([
      box("tkhd", tkhdPayload),
      box(
        "mdia",
        Buffer.concat([
          box("mdhd", mdhdPayload),
          box("hdlr", videHdlr),
          box("minf", box("stbl", Buffer.concat([box("stsd", stsdVideo), box("stts", sttsVideo)])))
        ])
      )
    ])
  );

  const children = [box("mvhd", mvhdPayload), videoTrak];

  if (options.audioFourcc) {
    const sounHdlr = Buffer.alloc(24);
    sounHdlr.write("soun", 8, 4, "latin1");
    const stsdAudio = Buffer.alloc(24);
    stsdAudio.writeUInt32BE(1, 4);
    stsdAudio.writeUInt32BE(16, 8);
    stsdAudio.write(options.audioFourcc, 12, 4, "latin1");
    children.push(
      box(
        "trak",
        box(
          "mdia",
          Buffer.concat([
            box("hdlr", sounHdlr),
            box("minf", box("stbl", box("stsd", stsdAudio)))
          ])
        )
      )
    );
  }

  return Buffer.concat(children);
}

test("parseMp4MoovBuffer extracts H.264/AAC, duration, FPS, and rotated phone dimensions without ffprobe", () => {
  const moov = buildSyntheticMoov({
    durationSec: 15,
    width: 1920,
    height: 1080,
    rotated90: true,
    videoFourcc: "avc1",
    audioFourcc: "mp4a",
    frameCount: 450
  });

  const info = parseMp4MoovBuffer(moov, 12_345_678, "video/mp4");
  assert.equal(info.durationSec, 15);
  // Swapped because rotated90 is true!
  assert.equal(info.width, 1080);
  assert.equal(info.height, 1920);
  assert.equal(info.videoCodec, "h264");
  assert.equal(info.audioCodec, "aac");
  assert.equal(info.fps, 30);
  assert.equal(info.sizeBytes, 12_345_678);
});

test("parseMp4MoovBuffer maps hvc1 to hevc and handles missing audio", () => {
  const moov = buildSyntheticMoov({
    durationSec: 20,
    width: 1080,
    height: 1920,
    videoFourcc: "hvc1",
    frameCount: 1200
  });

  const info = parseMp4MoovBuffer(moov, 5_000_000, "video/quicktime");
  assert.equal(info.videoCodec, "hevc");
  assert.equal(info.audioCodec, null);
  assert.equal(info.fps, 60);
});

test("ensureYouTubeShortHashtag appends #Shorts when missing and preserves existing tag", () => {
  assert.equal(ensureYouTubeShortHashtag("Quick tip"), "Quick tip\n\n#Shorts");
  assert.equal(ensureYouTubeShortHashtag(""), "#Shorts");
  assert.equal(ensureYouTubeShortHashtag("Already #shorts tagged"), "Already #shorts tagged");
  assert.equal(ensureYouTubeShortHashtag("Already #short tagged"), "Already #short tagged");
  const nearLimit = "A".repeat(4998);
  assert.equal(ensureYouTubeShortHashtag(nearLimit), nearLimit);
});
