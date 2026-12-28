import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MIGRATION_ADVISORY_LOCK_ID,
  runMigrations,
  withAdvisoryLock,
  type AdvisoryLockClient
} from "../src/server/db.js";
import { getReadinessState, setReadinessState } from "../src/server/routes/health.js";

function createMockClient(handler: (sql: string, params?: unknown[]) => { rows: unknown[]; rowCount?: number } | never) {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const releaseCalls: Array<Error | boolean | undefined> = [];
  let endCalls = 0;

  const client: AdvisoryLockClient = {
    query: async <T>(sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return handler(sql, params) as { rows: T[]; rowCount?: number };
    },
    release: (err?: Error | boolean) => {
      releaseCalls.push(err);
    }
  };

  const dedicatedClient: AdvisoryLockClient = {
    query: async <T>(sql: string, params?: unknown[]) => {
      queries.push({ sql, params });
      return handler(sql, params) as { rows: T[]; rowCount?: number };
    },
    end: async () => {
      endCalls++;
    }
  };

  return { queries, releaseCalls, getEndCalls: () => endCalls, client, dedicatedClient };
}

test("withAdvisoryLock (xact) wraps critical section in BEGIN/SET LOCAL/pg_advisory_xact_lock/COMMIT", async () => {
  const mock = createMockClient(() => ({ rows: [{ ok: true }] }));
  const result = await withAdvisoryLock(
    {
      name: "test-xact",
      key: { kind: "int", id: 12345 },
      mode: "xact",
      lockTimeoutMs: 5000,
      statementTimeoutMs: 12000,
      pool: { connect: async () => mock.client }
    },
    async () => "done"
  );

  assert.deepEqual(result, { acquired: true, value: "done" });
  const sqls = mock.queries.map((q) => q.sql);
  assert.deepEqual(sqls, [
    "BEGIN",
    "SET LOCAL lock_timeout = '5000ms'",
    "SET LOCAL statement_timeout = '12000ms'",
    "SELECT pg_advisory_xact_lock($1) AS ok",
    "COMMIT"
  ]);
  assert.deepEqual(mock.queries[3].params, [12345]);
  // Xact locks auto-release on COMMIT, so pooled client may be returned cleanly
  assert.deepEqual(mock.releaseCalls, [false]);
});

test("withAdvisoryLock (xact, tryOnly) rolls back cleanly when lock unavailable", async () => {
  const mock = createMockClient((sql) => {
    if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ ok: false }] };
    return { rows: [] };
  });
  let ran = false;
  const result = await withAdvisoryLock(
    {
      name: "test-try-xact",
      key: { kind: "text", value: "upload:abc" },
      mode: "xact",
      tryOnly: true,
      pool: { connect: async () => mock.client }
    },
    async () => {
      ran = true;
      return "should-not-run";
    }
  );

  assert.equal(ran, false);
  assert.deepEqual(result, { acquired: false });
  assert.ok(mock.queries.some((q) => q.sql === "ROLLBACK"));
  assert.deepEqual(mock.releaseCalls, [false]);
});

test("withAdvisoryLock (xact) destroys pooled client if ROLLBACK fails", async () => {
  const mock = createMockClient((sql) => {
    if (sql === "ROLLBACK") throw new Error("connection broken");
    return { rows: [] };
  });

  await assert.rejects(
    () =>
      withAdvisoryLock(
        {
          name: "test-rollback-fail",
          key: { kind: "pair", a: 1, b: 2 },
          mode: "xact",
          pool: { connect: async () => mock.client }
        },
        async () => {
          throw new Error("boom");
        }
      ),
    /boom/
  );
  assert.deepEqual(mock.releaseCalls, [true]);
});

test("withAdvisoryLock (session) ALWAYS destroys client and warns when pg_advisory_unlock returns false", async () => {
  const warnings: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  try {
    const mock = createMockClient((sql) => {
      if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
      if (sql.includes("pg_advisory_unlock")) return { rows: [{ ok: false }] };
      return { rows: [] };
    });

    const res = await withAdvisoryLock(
      {
        name: "automation-tick",
        key: { kind: "int", id: 742918555 },
        mode: "session",
        tryOnly: true,
        pool: { connect: async () => mock.client }
      },
      async () => 42
    );

    assert.deepEqual(res, { acquired: true, value: 42 });
    // Session-lock clients must ALWAYS be destroyed (release(true)), never returned to pool
    assert.deepEqual(mock.releaseCalls, [true]);
    assert.ok(warnings.some((w) => w.includes("pg_advisory_unlock returned false") && w.includes("automation-tick")));
  } finally {
    console.warn = origWarn;
  }
});

test("withAdvisoryLock (session) calls end() on dedicated client even when fn throws", async () => {
  const mock = createMockClient((sql) => {
    if (sql.includes("pg_try_advisory_lock")) return { rows: [{ ok: true }] };
    if (sql.includes("pg_advisory_unlock")) return { rows: [{ ok: true }] };
    return { rows: [] };
  });

  await assert.rejects(
    () =>
      withAdvisoryLock(
        {
          name: "upload:vid-1",
          key: { kind: "text", value: "upload:vid-1" },
          mode: "session",
          tryOnly: true,
          clientFactory: async () => mock.dedicatedClient
        },
        async () => {
          throw new Error("upload failed");
        }
      ),
    /upload failed/
  );
  assert.equal(mock.getEndCalls(), 1);
  assert.ok(mock.queries.some((q) => q.sql.includes("pg_advisory_unlock")));
});

test("withAdvisoryLock formats Postgres 55P03 lock_timeout with lock name and key", async () => {
  const mock = createMockClient((sql) => {
    if (sql.includes("pg_advisory_xact_lock")) {
      const err = new Error("canceling statement due to lock timeout") as Error & { code?: string };
      err.code = "55P03";
      throw err;
    }
    return { rows: [] };
  });

  await assert.rejects(
    () =>
      withAdvisoryLock(
        {
          name: "migrations",
          key: { kind: "int", id: MIGRATION_ADVISORY_LOCK_ID },
          mode: "xact",
          lockTimeoutMs: 15000,
          clientFactory: async () => mock.dedicatedClient
        },
        async () => "never"
      ),
    (err: { code?: string; message?: string }) =>
      err.code === "55P03" &&
      Boolean(err.message?.includes('Timed out waiting for advisory lock "migrations"')) &&
      Boolean(err.message?.includes(String(MIGRATION_ADVISORY_LOCK_ID)))
  );
  assert.equal(mock.getEndCalls(), 1);
});

test("runMigrations uses per-migration transactions under dedicated advisory lock with timeouts and destroys client (A3)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "relay-mig-test-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "001_test.sql"), "CREATE TABLE t (id INT);");
    const mock = createMockClient((sql) => {
      if (sql.startsWith("SELECT version FROM schema_migrations")) return { rows: [] };
      return { rows: [{ ok: true }] };
    });

    const applied = await runMigrations(tmpDir, {
      lockTimeoutMs: 5000,
      statementTimeoutMs: 20000,
      clientFactory: async () => mock.dedicatedClient
    });

    assert.deepEqual(applied, ["001_test.sql"]);
    const sqls = mock.queries.map((q) => q.sql);
    assert.equal(sqls[0], "SET lock_timeout = '5000ms'");
    assert.equal(sqls[1], "SET statement_timeout = '20000ms'");
    assert.equal(sqls[2], "SELECT pg_advisory_lock($1)");
    assert.deepEqual(mock.queries[2].params, [MIGRATION_ADVISORY_LOCK_ID]);
    assert.ok(sqls.includes("BEGIN"));
    assert.ok(sqls.includes("COMMIT"));
    assert.equal(sqls[sqls.length - 1], "SELECT pg_advisory_unlock($1) AS ok");
    assert.equal(mock.getEndCalls(), 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("no route or job file bypasses withAdvisoryLock with raw session-level advisory locks", () => {
  const files = [
    "src/server/automation.ts",
    "src/server/routes/uploads.ts",
    "src/server/routes/oauth.ts"
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.resolve(rel), "utf8");
    assert.ok(!content.includes("pg_try_advisory_lock"), `${rel} must use withAdvisoryLock`);
    assert.ok(!content.includes("pg_advisory_unlock"), `${rel} must use withAdvisoryLock`);
    assert.ok(content.includes("withAdvisoryLock"), `${rel} should import withAdvisoryLock`);
  }
});

test("health readiness state toggles cleanly between starting, ready, and failed", () => {
  setReadinessState("starting");
  assert.equal(getReadinessState(), "starting");
  setReadinessState("failed", "lock timeout");
  assert.equal(getReadinessState(), "failed");
  setReadinessState("ready");
  assert.equal(getReadinessState(), "ready");
});
