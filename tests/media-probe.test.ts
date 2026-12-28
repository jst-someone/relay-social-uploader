import test from "node:test";
import assert from "node:assert/strict";
import { describeFfprobeExit, FfprobeUnavailableError } from "../src/server/media.js";
import { validateVideoForPlatforms } from "../src/shared/validation.js";

test("describeFfprobeExit classifies SIGKILL, SIGSEGV, null code, and non-zero exit codes", () => {
  const sigkill = describeFfprobeExit(null, "SIGKILL", "");
  assert.ok(sigkill instanceof FfprobeUnavailableError);
  assert.equal(sigkill.reason, "signal");
  assert.equal(sigkill.signal, "SIGKILL");
  assert.ok(sigkill.message.includes("SIGKILL"));
  assert.ok(sigkill.message.includes("out of memory"));

  const nullCode = describeFfprobeExit(null, null, "");
  assert.ok(nullCode instanceof FfprobeUnavailableError);
  assert.equal(nullCode.reason, "signal");
  assert.ok(nullCode.message.includes("without a status code"));

  const segfault = describeFfprobeExit(null, "SIGSEGV", "core dumped");
  assert.ok(segfault instanceof FfprobeUnavailableError);
  assert.ok(segfault.message.includes("SIGSEGV"));
  assert.ok(segfault.message.includes("core dumped"));

  const badFile = describeFfprobeExit(1, null, "Invalid data found when processing input");
  assert.ok(!(badFile instanceof FfprobeUnavailableError));
  assert.equal(badFile.message, "Invalid data found when processing input");
});

test("validateVideoForPlatforms keeps platforms compatible with probeWarning while blocking on hard probeError", () => {
  const info = {
    durationSec: 30,
    width: 1080,
    height: 1920,
    fps: null,
    videoCodec: null,
    audioCodec: null,
    sizeBytes: 5 * 1024 * 1024,
    mimeType: "video/mp4"
  };

  const warned = validateVideoForPlatforms(info, null, {
    probeWarning: "Server video inspection skipped (SIGKILL); using browser metadata."
  });
  for (const p of ["youtube", "instagram", "facebook", "tiktok"] as const) {
    assert.equal(warned[p].compatible, true);
    assert.equal(warned[p].blockers.length, 0);
    assert.ok(warned[p].warnings.some((w) => w.includes("browser metadata")));
  }

  const blocked = validateVideoForPlatforms(info, "File does not appear to contain a valid video stream.");
  for (const p of ["youtube", "instagram", "facebook", "tiktok"] as const) {
    assert.equal(blocked[p].compatible, false);
    assert.ok(blocked[p].blockers.length > 0);
  }
});
