import test from "node:test";
import assert from "node:assert/strict";
import {
  composePlatformCaption,
  ensureYouTubeShortHashtag,
  extractHashtags,
  formatProviderFailureReason,
  validateInstagramUsername
} from "../src/shared/validation.js";
import { parseMp4MoovBuffer } from "../src/server/mp4Probe.js";
import { fetchInstagramAccounts } from "../src/server/providers/instagram.js";
import { fetchFacebookPagesDetailed } from "../src/server/providers/facebook.js";

test("B17: Unicode hashtags are extracted/trimmed without collapsing prose spaces or deleting kept duplicates", () => {
  const tags = extractHashtags("Check #हिंदी #café #Tag1 #tag1");
  assert.deepEqual(tags, ["#हिंदी", "#café", "#tag1"]);

  const trimmed = composePlatformCaption(
    "Hello  world\n\nKeep #one and #one and #two #three #four #five #six #seven",
    [],
    "instagram"
  );
  assert.equal(trimmed.usedHashtags, 5);
  assert.ok(trimmed.caption.includes("Hello  world\n\n"));
  assert.ok(!trimmed.caption.includes("#six"));
  assert.ok(!trimmed.caption.includes("#seven"));

  // IG override merges separate hashtags up to 30 API limit instead of silently dropping them
  const merged = composePlatformCaption("Override prose #inline1", ["#extra1", "#extra2"], "instagram", {
    isExplicitOverride: true
  });
  assert.equal(merged.usedHashtags, 3);
  assert.ok(merged.caption.includes("#extra1"));
  assert.ok(merged.caption.includes("#extra2"));
});

test("B18: validateInstagramUsername rejects leading/trailing/consecutive dots", () => {
  assert.equal(validateInstagramUsername("@.foo").valid, false);
  assert.equal(validateInstagramUsername("@foo.").valid, false);
  assert.equal(validateInstagramUsername("@foo..bar").valid, false);
  assert.equal(validateInstagramUsername("@valid.user_1").valid, true);
});

test("B19: ensureYouTubeShortHashtag trims to 14 + #Shorts = 15 hashtags max", () => {
  const many = Array.from({ length: 18 }, (_, i) => `#t${i + 1}`).join(" ");
  const out = ensureYouTubeShortHashtag(`Intro prose ${many}`);
  const finalTags = extractHashtags(out);
  assert.equal(finalTags.length, 15);
  assert.ok(finalTags.includes("#shorts"));
  assert.ok(finalTags.includes("#t1"));
  assert.ok(!finalTags.includes("#t15"));
});

test("B26: formatProviderFailureReason checks needs_check FIRST before auth/token codes", () => {
  const res = formatProviderFailureReason("190", "token expired", "needs_check");
  assert.equal(res.category, "needs_check");
  assert.ok(res.summary.toLowerCase().includes("may already be live"));
  assert.ok(!res.summary.toLowerCase().includes("reconnect"));
});

test("B14: transient debug_token 503 warns instead of blocking when Instagram accounts were already discovered", async () => {
  const mockFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("/assigned_instagram_accounts")) {
      return new Response(
        JSON.stringify({ data: [{ id: "ig1", username: "creator", name: "Creator" }] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    if (u.includes("/debug_token")) {
      return new Response("service unavailable", { status: 503 });
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200 });
  }) as typeof fetch;

  const accounts = await fetchInstagramAccounts("tok", mockFetch);
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].id, "ig1");
});

test("B15: Facebook Page with explicit empty tasks:[] is dropped as non-publishable", async () => {
  const mockFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    if (u.includes("/me/accounts")) {
      return new Response(
        JSON.stringify({
          data: [{ id: "pg_empty", name: "No Role Page", access_token: "tok", tasks: [] }]
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { "content-type": "application/json" }
    });
  }) as typeof fetch;

  const res = await fetchFacebookPagesDetailed("user-tok", mockFetch);
  assert.equal(res.pages.length, 0);
  assert.equal(res.diagnostics.droppedMissingTask, 1);
});

test("B24: parseMp4MoovBuffer detects MP3 objectTypeIndication inside mp4a esds", () => {
  const box = (type: string, payload: Buffer): Buffer => {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 4, "latin1");
    return Buffer.concat([hdr, payload]);
  };
  const hdlr = (handler: string) => {
    const p = Buffer.alloc(24);
    p.write(handler, 8, 4, "latin1");
    return box("hdlr", p);
  };
  // Build esds with ES_Descriptor(0x03) -> DecoderConfigDescriptor(0x04) -> OTI=0x6b (MP3)
  const esdsPayload = Buffer.from([
    0, 0, 0, 0, // version + flags
    0x03, 0x09, // ES_Descriptor len 9
    0x00, 0x01, 0x00, // ES_ID + flags=0
    0x04, 0x04, // DecoderConfigDescriptor len 4
    0x6b, // objectTypeIndication = MP3
    0x15, 0x00, 0x00
  ]);
  const mp4aHeader = Buffer.alloc(28); // AudioSampleEntry v0
  const mp4a = box("mp4a", Buffer.concat([mp4aHeader, box("esds", esdsPayload)]));
  const stsd = box("stsd", Buffer.concat([Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), mp4a]));
  const trak = box("trak", box("mdia", Buffer.concat([hdlr("soun"), box("minf", box("stbl", stsd))])));
  const info = parseMp4MoovBuffer(trak, 1024, "video/mp4");
  assert.equal(info.audioCodec, "mp3");
});
