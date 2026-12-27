import argon2 from "argon2";
import type { Request, Response, NextFunction } from "express";
import { config } from "./config.js";
import { randomToken, sha256Hex, timingSafeEqualStr } from "./crypto.js";
import { query } from "./db.js";

export const SESSION_COOKIE_NAME = "relay_session";
const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

export interface SessionInfo {
  idHash: string;
  email: string;
  expiresAt: string;
}

declare global {
  namespace Express {
    interface Request {
      session?: SessionInfo;
    }
  }
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 4
  });
}

export async function verifyAdminCredentials(email: string, password: string): Promise<boolean> {
  if (!config.adminEmail || !config.adminPasswordHash) {
    throw new Error("ADMIN_EMAIL and ADMIN_PASSWORD_HASH must be configured.");
  }
  const normalized = email.trim().toLowerCase();
  const emailOk = timingSafeEqualStr(normalized, config.adminEmail);
  let passwordOk = false;
  try {
    passwordOk = await argon2.verify(config.adminPasswordHash, password);
  } catch {
    passwordOk = false;
  }
  return emailOk && passwordOk;
}

export async function createSession(res: Response, email: string): Promise<SessionInfo> {
  const rawId = randomToken(32);
  const idHash = sha256Hex(rawId);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await query(
    `INSERT INTO sessions (id_hash, email, expires_at)
     VALUES ($1, $2, $3)`,
    [idHash, email, expiresAt.toISOString()]
  );

  // Lazy cleanup of expired sessions
  void query(`DELETE FROM sessions WHERE expires_at < NOW()`).catch(() => undefined);

  res.cookie(SESSION_COOKIE_NAME, rawId, {
    httpOnly: true,
    secure: config.isHttps || config.isProduction,
    sameSite: "lax",
    path: "/",
    expires: expiresAt
  });

  return { idHash, email, expiresAt: expiresAt.toISOString() };
}

export async function destroySession(req: Request, res: Response): Promise<void> {
  const rawId = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof rawId === "string" && rawId.length > 0) {
    const idHash = sha256Hex(rawId);
    await query(`DELETE FROM sessions WHERE id_hash = $1`, [idHash]);
  }
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: config.isHttps || config.isProduction,
    sameSite: "lax",
    path: "/"
  });
}

export async function getSessionFromRequest(req: Request): Promise<SessionInfo | null> {
  const rawId = req.cookies?.[SESSION_COOKIE_NAME];
  if (typeof rawId !== "string" || rawId.length < 16) return null;

  const idHash = sha256Hex(rawId);
  const result = await query<{ id_hash: string; email: string; expires_at: Date }>(
    `SELECT id_hash, email, expires_at
     FROM sessions
     WHERE id_hash = $1 AND expires_at > NOW()`,
    [idHash]
  );

  if (result.rowCount === 0) return null;
  const row = result.rows[0];
  return {
    idHash: row.id_hash,
    email: row.email,
    expiresAt: row.expires_at.toISOString()
  };
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  getSessionFromRequest(req)
    .then((session) => {
      if (!session) {
        res.status(401).json({ error: "Authentication required." });
        return;
      }
      req.session = session;
      next();
    })
    .catch((err) => {
      console.error("[auth] Session lookup error:", err.message);
      res.status(500).json({ error: "Session verification failed." });
    });
}
