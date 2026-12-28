import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { config } from "./config.js";

const { Client, Pool } = pg;

export type QueryResultRow = pg.QueryResultRow;
export type QueryClient = pg.Pool | pg.PoolClient;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const MIGRATION_ADVISORY_LOCK_ID = 742_918_304;
export const DEFAULT_LOCK_TIMEOUT_MS = 15_000;
export const DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS = 60_000;

let poolInstance: pg.Pool | null = null;
let warnedPoolerForSessionLock = false;

function stripSslModeOnly(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.searchParams.delete("sslmode");
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([?&])sslmode=[^&]*&?/i, "$1").replace(/[?&]$/, "");
  }
}

export function resolveDbSslConfig(
  databaseUrl: string,
  env: NodeJS.ProcessEnv = process.env
): { connectionString: string; ssl?: { rejectUnauthorized: boolean; checkServerIdentity?: () => undefined } } {
  const modeMatch = databaseUrl.match(/[?&]sslmode=([^&]+)/i);
  const explicitMode = modeMatch?.[1]?.toLowerCase();

  // Explicit sslmode=disable should NOT be forced into TLS
  if (explicitMode === "disable") {
    return { connectionString: databaseUrl };
  }
  const hasCertParams = /[?&](sslcert|sslkey|sslrootcert)=/i.test(databaseUrl);
  const useSsl =
    env.DB_SSL === "true" ||
    (explicitMode !== undefined && ["require", "verify-full", "verify-ca"].includes(explicitMode)) ||
    (!explicitMode && (databaseUrl.includes("supabase") || databaseUrl.includes("neon.tech")));

  if (!useSsl) {
    return { connectionString: databaseUrl };
  }
  // If client-cert / private-CA params are present, let pg honor them directly
  if (hasCertParams && env.DB_SSL_REJECT_UNAUTHORIZED !== "false") {
    return { connectionString: databaseUrl };
  }
  const rejectUnauthorized = env.DB_SSL_REJECT_UNAUTHORIZED !== "false";
  // pg parses sslmode= from connectionString and overrides explicit ssl options,
  // which would silently ignore DB_SSL_REJECT_UNAUTHORIZED=false. Strip only sslmode.
  // For verify-ca, verify the CA chain without rejecting hostname mismatch.
  const ssl: { rejectUnauthorized: boolean; checkServerIdentity?: () => undefined } = {
    rejectUnauthorized,
    ...(rejectUnauthorized && explicitMode === "verify-ca"
      ? { checkServerIdentity: () => undefined }
      : {})
  };
  return {
    connectionString: stripSslModeOnly(databaseUrl),
    ssl
  };
}

export function getPool(): pg.Pool {
  if (!poolInstance) {
    if (!config.databaseUrl) {
      throw new Error("DATABASE_URL is not configured.");
    }
    const { connectionString, ssl } = resolveDbSslConfig(config.databaseUrl);
    poolInstance = new Pool({
      connectionString,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ...(ssl ? { ssl } : {})
    });
    poolInstance.on("error", (err) => {
      console.error("[db] Unexpected idle client error:", err.message);
    });
  }
  return poolInstance;
}

export function getDedicatedDatabaseUrl(): string {
  const direct = process.env.DIRECT_DATABASE_URL?.trim();
  return direct || config.databaseUrl;
}

function isPoolerUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.includes("-pooler.");
  } catch {
    return rawUrl.includes("-pooler.");
  }
}

export interface AdvisoryLockClient {
  query: <T extends QueryResultRow = QueryResultRow>(
    text: string,
    params?: unknown[]
  ) => Promise<{ rows: T[]; rowCount?: number | null }>;
  release?: (err?: Error | boolean) => void;
  end?: () => Promise<void>;
}

export async function createDedicatedClient(rawUrl?: string): Promise<AdvisoryLockClient> {
  const targetUrl = rawUrl || getDedicatedDatabaseUrl();
  if (!targetUrl) {
    throw new Error("DATABASE_URL is not configured.");
  }
  const { connectionString, ssl } = resolveDbSslConfig(targetUrl);
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    ...(ssl ? { ssl } : {})
  });
  await client.connect();
  return client as unknown as AdvisoryLockClient;
}

async function destroyClient(client: AdvisoryLockClient): Promise<void> {
  if (typeof client.release === "function") {
    try {
      client.release(true);
    } catch {
      // ignore destroy error
    }
    return;
  }
  if (typeof client.end === "function") {
    await client.end().catch(() => undefined);
  }
}

export type AdvisoryLockKey =
  | { kind: "int"; id: number }
  | { kind: "pair"; a: number; b: number }
  | { kind: "text"; value: string };

export interface AdvisoryLockOptions {
  name: string;
  key: AdvisoryLockKey;
  mode: "xact" | "session";
  tryOnly?: boolean;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  /** Optional pool override (primarily for tests) */
  pool?: { connect: () => Promise<AdvisoryLockClient> };
  /** Optional dedicated client factory override (primarily for tests) */
  clientFactory?: () => Promise<AdvisoryLockClient>;
}

export type AdvisoryLockResult<T> =
  | { acquired: true; value: T }
  | { acquired: false };

function buildLockSql(
  key: AdvisoryLockKey,
  mode: "xact" | "session",
  op: "lock" | "unlock"
): { sql: string; params: unknown[] } {
  const prefix =
    op === "unlock"
      ? "pg_advisory_unlock"
      : mode === "xact"
      ? "pg_advisory_xact_lock"
      : "pg_advisory_lock";
  if (key.kind === "int") {
    return { sql: `SELECT ${prefix}($1) AS ok`, params: [key.id] };
  }
  if (key.kind === "pair") {
    return { sql: `SELECT ${prefix}($1, $2) AS ok`, params: [key.a, key.b] };
  }
  return { sql: `SELECT ${prefix}(hashtextextended($1, 0)) AS ok`, params: [key.value] };
}

function buildTryLockSql(
  key: AdvisoryLockKey,
  mode: "xact" | "session"
): { sql: string; params: unknown[] } {
  const fn = mode === "xact" ? "pg_try_advisory_xact_lock" : "pg_try_advisory_lock";
  if (key.kind === "int") {
    return { sql: `SELECT ${fn}($1) AS ok`, params: [key.id] };
  }
  if (key.kind === "pair") {
    return { sql: `SELECT ${fn}($1, $2) AS ok`, params: [key.a, key.b] };
  }
  return { sql: `SELECT ${fn}(hashtextextended($1, 0)) AS ok`, params: [key.value] };
}

function describeKey(key: AdvisoryLockKey): string {
  if (key.kind === "int") return String(key.id);
  if (key.kind === "pair") return `${key.a},${key.b}`;
  return key.value;
}

function formatTimeoutError(err: unknown, options: AdvisoryLockOptions, timeoutMs: number): unknown {
  const pgErr = err as { code?: string; message?: string };
  if (pgErr?.code === "55P03") {
    const wrapped = new Error(
      `Timed out waiting for advisory lock "${options.name}" (${describeKey(options.key)}) after ${timeoutMs}ms.`
    );
    (wrapped as { code?: string; cause?: unknown }).code = "55P03";
    (wrapped as { code?: string; cause?: unknown }).cause = err;
    return wrapped;
  }
  if (pgErr?.code === "57014") {
    const wrapped = new Error(
      `Statement timed out while holding advisory lock "${options.name}" (${describeKey(options.key)}): ${pgErr.message ?? "canceled"}.`
    );
    (wrapped as { code?: string; cause?: unknown }).code = "57014";
    (wrapped as { code?: string; cause?: unknown }).cause = err;
    return wrapped;
  }
  return err;
}

/**
 * Shared advisory-lock helper safe under PgBouncer transaction-mode pooling:
 * - mode: "xact" wraps the critical section in a single transaction with
 *   SET LOCAL lock_timeout (and optional statement_timeout) and uses
 *   pg_advisory_xact_lock / pg_try_advisory_xact_lock so Postgres auto-releases
 *   the lock on COMMIT/ROLLBACK.
 * - mode: "session" ALWAYS uses a dedicated non-pooled client (or destroys the
 *   borrowed client via release(true)), verifies pg_advisory_unlock's boolean
 *   result, and NEVER returns a session-locked connection to the pool.
 */
export async function withAdvisoryLock<T>(
  options: AdvisoryLockOptions,
  fn: (client: AdvisoryLockClient) => Promise<T>
): Promise<AdvisoryLockResult<T>> {
  const lockTimeoutMs = Math.max(100, Math.floor(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS));
  const useDedicated = options.mode === "session" || Boolean(options.clientFactory);

  if (options.mode === "session" && !options.clientFactory && !options.pool) {
    const targetUrl = getDedicatedDatabaseUrl();
    if (!warnedPoolerForSessionLock && isPoolerUrl(targetUrl)) {
      warnedPoolerForSessionLock = true;
      console.warn(
        `[db] WARNING: Session advisory lock "${options.name}" is using a -pooler. URL. Set DIRECT_DATABASE_URL to your non-pooled Neon endpoint to guarantee lock safety.`
      );
    }
  }

  let client: AdvisoryLockClient;
  let borrowedFromPool = false;

  if (options.clientFactory) {
    client = await options.clientFactory();
  } else if (options.pool) {
    client = await options.pool.connect();
    borrowedFromPool = true;
  } else if (options.mode === "session") {
    client = await createDedicatedClient();
  } else {
    client = (await getPool().connect()) as unknown as AdvisoryLockClient;
    borrowedFromPool = true;
  }

  if (options.mode === "xact") {
    let txOpen = false;
    let shouldDestroy = useDedicated;
    try {
      await client.query("BEGIN");
      txOpen = true;
      await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
      if (options.statementTimeoutMs && options.statementTimeoutMs > 0) {
        const stmtMs = Math.max(100, Math.floor(options.statementTimeoutMs));
        await client.query(`SET LOCAL statement_timeout = '${stmtMs}ms'`);
      }

      if (options.tryOnly) {
        const trySql = buildTryLockSql(options.key, "xact");
        const res = await client.query<{ ok: boolean }>(trySql.sql, trySql.params);
        if (!res.rows[0]?.ok) {
          await client.query("ROLLBACK").catch(() => {
            shouldDestroy = true;
          });
          txOpen = false;
          return { acquired: false };
        }
      } else {
        const lockSql = buildLockSql(options.key, "xact", "lock");
        await client.query(lockSql.sql, lockSql.params);
      }

      const value = await fn(client);
      await client.query("COMMIT");
      txOpen = false;
      return { acquired: true, value };
    } catch (err) {
      if (txOpen) {
        await client.query("ROLLBACK").catch(() => {
          shouldDestroy = true;
        });
        txOpen = false;
      }
      throw formatTimeoutError(err, options, lockTimeoutMs);
    } finally {
      if (shouldDestroy || !borrowedFromPool) {
        await destroyClient(client);
      } else {
        client.release?.(false);
      }
    }
  }

  // mode === "session": ALWAYS destroy client in finally, never return to pool
  let acquired = false;
  try {
    if (!options.tryOnly) {
      await client.query(`SET lock_timeout = '${lockTimeoutMs}ms'`);
    }
    if (options.statementTimeoutMs && options.statementTimeoutMs > 0) {
      const stmtMs = Math.max(100, Math.floor(options.statementTimeoutMs));
      await client.query(`SET statement_timeout = '${stmtMs}ms'`);
    }

    if (options.tryOnly) {
      const trySql = buildTryLockSql(options.key, "session");
      const res = await client.query<{ ok: boolean }>(trySql.sql, trySql.params);
      acquired = Boolean(res.rows[0]?.ok);
      if (!acquired) {
        return { acquired: false };
      }
    } else {
      const lockSql = buildLockSql(options.key, "session", "lock");
      await client.query(lockSql.sql, lockSql.params);
      acquired = true;
    }

    const value = await fn(client);
    return { acquired: true, value };
  } catch (err) {
    throw formatTimeoutError(err, options, lockTimeoutMs);
  } finally {
    if (acquired) {
      try {
        const unlockSql = buildLockSql(options.key, "session", "unlock");
        const unlockRes = await client.query<{ ok: boolean }>(unlockSql.sql, unlockSql.params);
        if (!unlockRes.rows[0]?.ok) {
          console.warn(
            `[db] WARNING: pg_advisory_unlock returned false for lock "${options.name}" (${describeKey(options.key)}); destroying connection.`
          );
        }
      } catch (unlockErr) {
        console.warn(
          `[db] WARNING: Failed to unlock "${options.name}" (${describeKey(options.key)}): ${unlockErr instanceof Error ? unlockErr.message : unlockErr}; destroying connection.`
        );
      }
    }
    await destroyClient(client);
  }
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return getPool().query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  let destroy = false;
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {
      destroy = true;
    });
    throw err;
  } finally {
    client.release(destroy);
  }
}

function resolveDefaultMigrationsDir(): string {
  const cwdCandidate = path.resolve(process.cwd(), "migrations");
  if (fsSync.existsSync(cwdCandidate)) return cwdCandidate;
  // Built layout: dist/server/server/db.js -> ../../../migrations
  const builtCandidate = path.resolve(MODULE_DIR, "../../../migrations");
  if (fsSync.existsSync(builtCandidate)) return builtCandidate;
  // Source layout: src/server/db.ts -> ../../migrations
  return path.resolve(MODULE_DIR, "../../migrations");
}

export interface RunMigrationsOptions {
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  clientFactory?: () => Promise<AdvisoryLockClient>;
}

/**
 * Runs pending SQL migrations inside a single transaction guarded by a
 * transaction-scoped advisory lock (`pg_advisory_xact_lock`) on a dedicated
 * non-pooled connection that is ALWAYS destroyed afterwards.
 *
 * Bounded by `lock_timeout` (default 15s) and `statement_timeout` (default 60s)
 * so deploys can never hang silently waiting on a stale advisory lock.
 */
export async function runMigrations(
  migrationsDir?: string,
  options?: RunMigrationsOptions
): Promise<string[]> {
  const dir = migrationsDir ?? resolveDefaultMigrationsDir();
  const files = (await fs.readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const lockResult = await withAdvisoryLock(
    {
      name: "migrations",
      key: { kind: "int", id: MIGRATION_ADVISORY_LOCK_ID },
      mode: "xact",
      tryOnly: false,
      lockTimeoutMs: options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS,
      statementTimeoutMs: options?.statementTimeoutMs ?? DEFAULT_MIGRATION_STATEMENT_TIMEOUT_MS,
      clientFactory: options?.clientFactory ?? (() => createDedicatedClient())
    },
    async (client) => {
      const newlyApplied: string[] = [];
      await client.query(
        `CREATE TABLE IF NOT EXISTS schema_migrations (
          version TEXT PRIMARY KEY,
          applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )`
      );

      const appliedRes = await client.query<{ version: string }>(
        "SELECT version FROM schema_migrations"
      );
      const applied = new Set(appliedRes.rows.map((r) => r.version));

      for (const file of files) {
        if (applied.has(file)) continue;
        const sql = await fs.readFile(path.join(dir, file), "utf8");
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        newlyApplied.push(file);
      }
      return newlyApplied;
    }
  );

  return lockResult.acquired ? lockResult.value : [];
}

export async function closePool(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}
