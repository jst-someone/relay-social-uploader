import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { config } from "../src/server/config.js";
import { isPoolerUrl, PoolerLockConfigError, withAdvisoryLock } from "../src/server/db.js";

test("withAdvisoryLock throws PoolerLockConfigError (503) on Neon -pooler URL without DIRECT_DATABASE_URL", async () => {
  const prevDb = config.databaseUrl;
  const prevDirect = process.env.DIRECT_DATABASE_URL;
  config.databaseUrl = "postgres://user:pass@ep-cool-pooler.us-east-1.aws.neon.tech/neondb";
  delete process.env.DIRECT_DATABASE_URL;
  try {
    assert.equal(isPoolerUrl(config.databaseUrl), true);
    assert.equal(isPoolerUrl("postgres://user:pass@ep-cool.us-east-1.aws.neon.tech/neondb"), false);

    let caught: unknown = null;
    try {
      await withAdvisoryLock(
        { name: "upload:test", key: { kind: "text", value: "upload:test" }, mode: "session" },
        async () => "ok"
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof PoolerLockConfigError, "Expected PoolerLockConfigError instance");
    assert.equal(caught.code, "POOLER_LOCK_CONFIG");
    assert.equal(caught.statusCode, 503);
    assert.match(caught.message, /DIRECT_DATABASE_URL/);
  } finally {
    config.databaseUrl = prevDb;
    if (prevDirect !== undefined) process.env.DIRECT_DATABASE_URL = prevDirect;
  }
});

test("library storage & folder counts match Library visibility and separate incomplete uploads", () => {
  const root = process.cwd();
  const libraryRoute = fs.readFileSync(path.join(root, "src/server/routes/library.ts"), "utf8");
  const videosRoute = fs.readFileSync(path.join(root, "src/server/routes/videos.ts"), "utf8");
  const libraryPage = fs.readFileSync(path.join(root, "src/client/pages/LibraryPage.tsx"), "utf8");
  const indexServer = fs.readFileSync(path.join(root, "src/server/index.ts"), "utf8");

  // Library visibility uses ('uploaded', 'needs_probe', 'delete_failed')
  assert.match(videosRoute, /upload_status IN \('uploaded', 'needs_probe', 'delete_failed'\)/);
  // Both folder count and storage active counts match that exact status list
  assert.match(
    libraryRoute,
    /LEFT JOIN videos v ON v\.folder_id = f\.id AND v\.r2_deleted_at IS NULL AND v\.upload_status IN \('uploaded', 'needs_probe', 'delete_failed'\)/
  );
  assert.match(
    libraryRoute,
    /COUNT\(CASE WHEN r2_deleted_at IS NULL AND upload_status IN \('uploaded', 'needs_probe', 'delete_failed'\) THEN 1 END\)/
  );
  assert.match(
    libraryRoute,
    /upload_status IN \('uploading', 'failed'\)\s+AND NOT EXISTS \(SELECT 1 FROM platform_posts pp WHERE pp\.video_id = videos\.id\)\s+AND \(upload_status = 'failed' OR updated_at < NOW\(\) - interval '30 minutes'\)/
  );
  assert.match(libraryRoute, /incompleteCount:\s*Number\(row\.incomplete_count\)/);
  assert.match(libraryRoute, /incompleteBytes:\s*Number\(row\.incomplete_bytes\)/);

  // Incomplete cleanup route recovers full B2 objects as needs_probe and only deletes rows with no posts
  assert.match(libraryRoute, /libraryRouter\.post\("\/incomplete-uploads\/cleanup"/);
  assert.match(libraryRoute, /upload_status = 'needs_probe'/);
  assert.match(libraryRoute, /NOT EXISTS \(SELECT 1 FROM platform_posts pp WHERE pp\.video_id = videos\.id\)/);

  // Library UI displays incomplete uploads notice & recovery button
  assert.match(libraryPage, /storage\.incompleteCount > 0/);
  assert.match(libraryPage, /handleCleanupIncomplete/);
  assert.match(libraryPage, /Recover \/ Clean up/);

  // Server surfaces POOLER_LOCK_CONFIG as HTTP 503 and warns at startup
  assert.match(indexServer, /errCode === "POOLER_LOCK_CONFIG"/);
  assert.match(indexServer, /isPoolerUrl\(getDedicatedDatabaseUrl\(\)\)/);
  assert.match(indexServer, /res\.status\(503\)\.json\(\{ error: msg \}\)/);
});
