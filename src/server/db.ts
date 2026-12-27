import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { config } from "./config.js";

const { Pool } = pg;

export type QueryResultRow = pg.QueryResultRow;
export type QueryClient = pg.Pool | pg.PoolClient;

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_ADVISORY_LOCK_ID = 742_918_304;

let poolInstance: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!poolInstance) {
    if (!config.databaseUrl) {
      throw new Error("DATABASE_URL is not configured.");
    }
    const useSsl =
      config.databaseUrl.includes("sslmode=require") ||
      config.databaseUrl.includes("supabase") ||
      config.databaseUrl.includes("neon.tech");
    const rejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED !== "false";
    poolInstance = new Pool({
      connectionString: config.databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      ...(useSsl ? { ssl: { rejectUnauthorized } } : {})
    });
    poolInstance.on("error", (err) => {
      console.error("[db] Unexpected idle client error:", err.message);
    });
  }
  return poolInstance;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return getPool().query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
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

export async function runMigrations(migrationsDir?: string): Promise<string[]> {
  const dir = migrationsDir ?? resolveDefaultMigrationsDir();
  const files = (await fs.readdir(dir))
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const client = await getPool().connect();
  const newlyApplied: string[] = [];
  try {
    // Advisory lock prevents concurrent restarts/deploys from racing migrations
    await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_ID]);
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
    );

    const appliedRes = await client.query<{ version: string }>("SELECT version FROM schema_migrations");
    const applied = new Set(appliedRes.rows.map((r) => r.version));

    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(dir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
        newlyApplied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_ID]).catch(() => undefined);
    client.release();
  }

  return newlyApplied;
}

export async function closePool(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}
