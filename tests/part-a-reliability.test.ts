import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runMigrations, withSharedSessionLockClient, type AdvisoryLockClient } from "../src/server/db.js";
import { preflightMediaUrl } from "../src/server/http.js";
import {
  fetchFacebookPagesDetailed,
  getFacebookRequestScopes
} from "../src/server/providers/facebook.js";
import { validateVideoForPlatforms } from "../src/shared/validation.js";

test("A2: withSharedSessionLockClient reuses a single dedicated client across locks and destroys it once", async () => {
  const queries: string[] = [];
  let created = 0;
  let ended = 0;

  const factory = async (): Promise<AdvisoryLockClient> => {
    created++;
    return {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes("pg_try_advisory_lock") || sql.includes("pg_advisory_unlock")) {
          return { rows: [{ ok: true }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      end: async () => {
        ended++;
      }
    };
  };

  await withSharedSessionLockClient(async (withLock) => {
    const r1 = await withLock("upload:a", { kind: "text", value: "upload:a" }, async () => 1);
    const r2 = await withLock("upload:b", { kind: "text", value: "upload:b" }, async () => 2);
    assert.deepEqual(r1, { acquired: true, value: 1 });
    assert.deepEqual(r2, { acquired: true, value: 2 });
  }, factory);

  assert.equal(created, 1);
  assert.equal(ended, 1);
  assert.equal(queries.filter((q) => q.includes("pg_try_advisory_lock")).length, 2);
  assert.equal(queries.filter((q) => q.includes("pg_advisory_unlock")).length, 2);
});

test("A3: runMigrations applies each migration in its own transaction, keeps earlier applied on failure, and handles CONCURRENTLY", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "relay-mig-"));
  await fs.writeFile(path.join(tmpDir, "001_ok.sql"), "CREATE TABLE t1 (id INT);");
  await fs.writeFile(path.join(tmpDir, "002_idx.sql"), "CREATE INDEX CONCURRENTLY idx_t1 ON t1(id);");
  await fs.writeFile(path.join(tmpDir, "003_bad.sql"), "BROKEN SQL;");

  const txLog: string[] = [];
  const appliedVersions = new Set<string>();
  let ended = 0;

  const factory = async (): Promise<AdvisoryLockClient> => ({
    query: async (sql: string, params?: unknown[]) => {
      txLog.push(sql.trim().split("\n")[0]);
      if (sql.includes("SELECT version FROM schema_migrations")) {
        return { rows: Array.from(appliedVersions).map((v) => ({ version: v })), rowCount: appliedVersions.size };
      }
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ ok: true }], rowCount: 1 };
      if (sql.includes("BROKEN SQL")) throw new Error("syntax error at or near BROKEN");
      if (sql.includes("INSERT INTO schema_migrations")) {
        appliedVersions.add(String(params?.[0]));
      }
      return { rows: [], rowCount: 0 };
    },
    end: async () => {
      ended++;
    }
  });

  try {
    await assert.rejects(
      () => runMigrations(tmpDir, { clientFactory: factory, lockTimeoutMs: 60_000, maxLockRetries: 0 }),
      /Migration 003_bad\.sql failed/
    );
    assert.ok(appliedVersions.has("001_ok.sql"), "001 should stay applied");
    assert.ok(appliedVersions.has("002_idx.sql"), "002 CONCURRENTLY should stay applied");
    assert.ok(!appliedVersions.has("003_bad.sql"), "003 should NOT be recorded");
    assert.ok(txLog.includes("COMMIT"));
    assert.ok(txLog.includes("ROLLBACK"));
    assert.equal(ended, 1);

    // Ensure CONCURRENTLY was NOT wrapped inside BEGIN/COMMIT
    const idxPos = txLog.findIndex((s) => s.includes("CREATE INDEX CONCURRENTLY"));
    assert.ok(idxPos > 0);
    assert.notEqual(txLog[idxPos - 1], "SET LOCAL statement_timeout = '180000ms'");
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("A3: runMigrations retries on 55P03 lock timeout and succeeds once lock clears", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "relay-mig-retry-"));
  let calls = 0;
  const factory = async (): Promise<AdvisoryLockClient> => ({
    query: async (sql: string) => {
      if (sql.includes("pg_advisory_lock")) {
        calls++;
        if (calls === 1) {
          const err = new Error("could not obtain lock") as Error & { code: string };
          err.code = "55P03";
          throw err;
        }
      }
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ ok: true }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
    end: async () => undefined
  });

  try {
    const res = await runMigrations(tmpDir, {
      clientFactory: factory,
      lockTimeoutMs: 1000,
      maxLockRetries: 2
    });
    assert.deepEqual(res, []);
    assert.equal(calls, 2);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("A6: validateVideoForPlatforms blocks videos with missing duration, resolution, or codec", () => {
  const map = validateVideoForPlatforms({
    durationSec: null,
    width: null,
    height: null,
    fps: null,
    videoCodec: null,
    audioCodec: null,
    sizeBytes: 1024 * 1024,
    mimeType: "video/mp4"
  });
  for (const p of ["youtube", "instagram", "facebook", "tiktok"] as const) {
    assert.equal(map[p].compatible, false, `${p} must not be compatible with missing metadata`);
    assert.ok(map[p].blockers.some((b) => b.includes("duration") && b.includes("resolution") && b.includes("video codec")));
  }
});

test("A8: preflightMediaUrl retries transient 503 and does not retry definitive 404", async () => {
  let transientCalls = 0;
  await preflightMediaUrl(
    "https://b2.example.com/v.mp4",
    1024,
    (async () => {
      transientCalls++;
      if (transientCalls === 1) return new Response("busy", { status: 503 });
      return new Response("x", {
        status: 206,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-0/1024" }
      });
    }) as typeof fetch,
    undefined,
    5_000,
    3
  );
  assert.equal(transientCalls, 2);

  let notFoundCalls = 0;
  await assert.rejects(
    () =>
      preflightMediaUrl(
        "https://b2.example.com/missing.mp4",
        1024,
        (async () => {
          notFoundCalls++;
          return new Response("nope", { status: 404 });
        }) as typeof fetch,
        undefined,
        5_000,
        3
      ),
    /HTTP 404/
  );
  assert.equal(notFoundCalls, 1);
});

test("A9: Facebook business_management scope is optional and discovery handles /me/businesses failure gracefully", async () => {
  const prev = process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
  try {
    process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT = "false";
    assert.ok(!getFacebookRequestScopes().includes("business_management"));
    assert.ok(getFacebookRequestScopes().includes("pages_manage_posts"));

    delete process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
    assert.ok(getFacebookRequestScopes().includes("business_management"));

    const mockFetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes("/me/accounts")) {
        return new Response(
          JSON.stringify({
            data: [{ id: "pg1", name: "Main Page", access_token: "ptok1", tasks: ["MANAGE"] }]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (u.includes("/me/businesses")) {
        return new Response(JSON.stringify({ error: { code: 10, message: "Missing business_management" } }), {
          status: 403,
          headers: { "content-type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const result = await fetchFacebookPagesDetailed("user-tok", mockFetch);
    assert.equal(result.pages.length, 1);
    assert.equal(result.pages[0].id, "pg1");
    assert.ok(result.diagnostics.warnings.some((w) => w.includes("business_management")));
  } finally {
    if (prev === undefined) delete process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT;
    else process.env.FACEBOOK_INCLUDE_BUSINESS_MANAGEMENT = prev;
  }
});
