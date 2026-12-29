import { config } from "./config.js";
import { decryptToken, encryptToken } from "./crypto.js";
import { query, withTransaction } from "./db.js";
import type { Platform } from "../shared/types.js";
import { ProviderError } from "./providers/types.js";
import { refreshGoogleToken } from "./providers/youtube.js";
import { refreshTikTokToken } from "./providers/tiktok.js";

export interface SocialAccountRow {
  id: string;
  platform: Platform;
  platform_account_id: string;
  name: string;
  username: string | null;
  avatar_url: string | null;
  access_token_enc: string;
  refresh_token_enc: string | null;
  expires_at: Date | null;
  refresh_expires_at: Date | null;
  scopes: string | null;
  status: "connected" | "needs_reconnect";
  last_error: string | null;
  extra_json: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

export const REFRESH_BUFFER_MS: Record<Platform, number> = {
  youtube: 5 * 60 * 1000, // 5 min before expiry
  tiktok: 10 * 60 * 1000, // 10 min before expiry
  instagram: 0, // Unified Login system-user access tokens do not use ig_refresh_token
  facebook: 0 // Page tokens obtained from long-lived user token don't rotate; reconnect on auth error
};

export class NeedsReconnectError extends Error {
  constructor(platform: Platform, message: string) {
    super(message);
    this.name = "NeedsReconnectError";
    this.platform = platform;
  }
  platform: Platform;
}

/**
 * Classifies token refresh errors conservatively:
 * - Only explicit auth failures (NeedsReconnectError, 401, Meta 190, invalid_grant,
 *   permanent 400/403 from OAuth token endpoint) force account reconnection.
 * - Transient 429/5xx, network/timeout errors, and unknown runtime errors stay retryable
 *   so an unexpected blip never disconnects a healthy account.
 */
export function classifyRefreshFailure(err: unknown): "reconnect" | "retryable" {
  if (err instanceof NeedsReconnectError) return "reconnect";
  if (err instanceof ProviderError) {
    if (err.needsReconnect) return "reconnect";
    if (err.retryable) return "retryable";
    if (err.code.endsWith("_REFRESH_INVALID_SHAPE")) {
      return "reconnect";
    }
    if (err.httpStatus === 400 || err.httpStatus === 403) return "reconnect";
    return "retryable";
  }
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    if (
      msg.includes("invalid encrypted token") ||
      msg.includes("unsupported state or unable to authenticate data") ||
      msg.includes("token_enc_key") ||
      msg.includes("bad decrypt") ||
      msg.includes("missing google refresh token") ||
      msg.includes("missing tiktok refresh token")
    ) {
      return "reconnect";
    }
  }
  return "retryable";
}

function advisoryLockKeyForAccount(accountId: string): [number, number] {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < accountId.length; i++) {
    const c = accountId.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) | 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) | 0;
  }
  return [h1, h2];
}

function safeExpiresInMs(raw: unknown, fallbackSeconds: number): number {
  const n = Number(raw);
  const secs = Number.isFinite(n) && n > 0 ? Math.min(n, 365 * 86_400 * 5) : fallbackSeconds;
  return secs * 1000;
}

// Per-account single-flight promise so concurrent callers never double-rotate tokens
// without holding any Postgres transaction or advisory lock across outbound HTTP (#3 C2).
const inflightRefreshByAccount = new Map<
  string,
  Promise<{ account: SocialAccountRow; accessToken: string }>
>();

/**
 * Returns a valid decrypted access token for an account.
 * - Uses short pg_advisory_xact_lock transactions for read/write only — NEVER holds
 *   a DB transaction or advisory lock across outbound refresh HTTP.
 * - Pass staleAccessToken when force-refreshing after a 401 so a second caller does
 *   not double-rotate a token that another caller already refreshed.
 * - Commits rotated tokens and `needs_reconnect` atomically even if caller aborts.
 */
export async function getValidToken(
  accountId: string,
  options: { forceRefresh?: boolean; staleAccessToken?: string; signal?: AbortSignal } = {}
): Promise<{
  account: SocialAccountRow;
  accessToken: string;
}> {
  const initialRes = await query<SocialAccountRow>(
    `SELECT * FROM social_accounts WHERE id = $1`,
    [accountId]
  );
  if (initialRes.rowCount === 0) {
    throw new Error(`Connected account ${accountId} was not found.`);
  }
  const initialAccount = initialRes.rows[0];
  if (initialAccount.status === "needs_reconnect") {
    throw new NeedsReconnectError(
      initialAccount.platform,
      initialAccount.last_error || `${initialAccount.platform} account needs reconnection.`
    );
  }

  const bufferMs = REFRESH_BUFFER_MS[initialAccount.platform];
  const expiresAtMs = initialAccount.expires_at ? initialAccount.expires_at.getTime() : null;
  const isNearExpiry =
    bufferMs > 0 && expiresAtMs !== null && expiresAtMs - Date.now() <= bufferMs;
  const shouldRefresh =
    isNearExpiry ||
    (Boolean(options.forceRefresh) &&
      initialAccount.platform !== "facebook" &&
      initialAccount.platform !== "instagram");

  if (!shouldRefresh) {
    try {
      const initialAad = `${initialAccount.platform}:${initialAccount.platform_account_id}`;
      const currentAccess = decryptToken(initialAccount.access_token_enc, config.tokenEncKey, initialAad);
      return { account: initialAccount, accessToken: currentAccess };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Stored token could not be decrypted.";
      await markAccountNeedsReconnect(initialAccount.id, msg).catch(() => undefined);
      throw new NeedsReconnectError(initialAccount.platform, msg);
    }
  }

  const performRefreshOutsideLock = async (
    targetAccountId: string,
    refreshOpts: { forceRefresh?: boolean; staleAccessToken?: string }
  ): Promise<{ account: SocialAccountRow; accessToken: string }> => {
  const [lockA, lockB] = advisoryLockKeyForAccount(targetAccountId);
  let accountForError: SocialAccountRow | null = initialAccount;
  let accountDeleted = false;

  try {
    // Phase 1: short locked read (NO HTTP inside transaction/lock)
    const plan = await withTransaction(async (client) => {
      await client.query(`SET LOCAL lock_timeout = '15000ms'`);
      await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [lockA, lockB]);

      const res = await client.query<SocialAccountRow>(
        `SELECT * FROM social_accounts WHERE id = $1`,
        [targetAccountId]
      );
      if (res.rowCount === 0 || !res.rows[0]) {
        accountDeleted = true;
        throw new Error(`Connected account ${targetAccountId} was disconnected during token refresh.`);
      }
      const account = res.rows[0];
      accountForError = account;

      if (account.status === "needs_reconnect") {
        throw new NeedsReconnectError(
          account.platform,
          account.last_error || `${account.platform} account needs reconnection.`
        );
      }

      const accountAad = `${account.platform}:${account.platform_account_id}`;
      const currentAccess = decryptToken(account.access_token_enc, config.tokenEncKey, accountAad);

      if (
        refreshOpts.forceRefresh &&
        refreshOpts.staleAccessToken &&
        currentAccess !== refreshOpts.staleAccessToken
      ) {
        return { kind: "ready" as const, account, accessToken: currentAccess };
      }

      const freshBuffer = REFRESH_BUFFER_MS[account.platform];
      const freshExp = account.expires_at ? account.expires_at.getTime() : null;
      const stillNeedsRefresh =
        Boolean(refreshOpts.forceRefresh) ||
        (freshBuffer > 0 && freshExp !== null && freshExp - Date.now() <= freshBuffer);

      if (!stillNeedsRefresh || account.platform === "facebook" || account.platform === "instagram") {
        return { kind: "ready" as const, account, accessToken: currentAccess };
      }

      if (!account.refresh_token_enc) {
        throw new NeedsReconnectError(
          account.platform,
          `Missing ${account.platform} refresh token. Reconnect ${account.platform}.`
        );
      }
      const refreshToken = decryptToken(account.refresh_token_enc, config.tokenEncKey, accountAad);
      return { kind: "refresh" as const, account, accountAad, refreshToken };
    });

    if (plan.kind === "ready") {
      return { account: plan.account, accessToken: plan.accessToken };
    }

    // Phase 2: outbound refresh HTTP completely OUTSIDE any DB transaction or advisory lock.
    // Never pass caller abort signal so job cancellation cannot drop a rotated refresh token.
    if (plan.account.platform === "youtube") {
      const refreshed = await refreshGoogleToken(plan.refreshToken, fetch);
      const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey, plan.accountAad);
      const newRefreshEnc = refreshed.refreshToken
        ? encryptToken(refreshed.refreshToken, config.tokenEncKey, plan.accountAad)
        : plan.account.refresh_token_enc;
      const newExpiresAt = new Date(Date.now() + safeExpiresInMs(refreshed.expiresIn, 3600));

      // Phase 3: short atomic write transaction; only write if refresh_token_enc hasn't changed
      // (so a slow refresh never overwrites a newer manual reconnect).
      const updated = await withTransaction(async (client) => {
        await client.query(`SET LOCAL lock_timeout = '15000ms'`);
        await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [lockA, lockB]);
        const upd = await client.query<SocialAccountRow>(
          `UPDATE social_accounts
           SET access_token_enc = $2,
               refresh_token_enc = $3,
               expires_at = $4,
               status = 'connected',
               last_error = NULL,
               updated_at = NOW()
           WHERE id = $1
             AND refresh_token_enc IS NOT DISTINCT FROM $5
           RETURNING *`,
          [plan.account.id, newAccessEnc, newRefreshEnc, newExpiresAt.toISOString(), plan.account.refresh_token_enc]
        );
        if (upd.rows[0]) return { row: upd.rows[0], keptNewer: false as const };
        const cur = await client.query<SocialAccountRow>(`SELECT * FROM social_accounts WHERE id = $1`, [
          plan.account.id
        ]);
        return { row: cur.rows[0] ?? null, keptNewer: true as const };
      });
      if (!updated.row) {
        accountDeleted = true;
        throw new Error(`Connected account ${plan.account.id} was disconnected during token update.`);
      }
      if (updated.keptNewer) {
        const freshAad = `${updated.row.platform}:${updated.row.platform_account_id}`;
        return {
          account: updated.row,
          accessToken: decryptToken(updated.row.access_token_enc, config.tokenEncKey, freshAad)
        };
      }
      return { account: updated.row, accessToken: refreshed.accessToken };
    }

    if (plan.account.platform === "tiktok") {
      const refreshed = await refreshTikTokToken(plan.refreshToken, fetch);
      const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey, plan.accountAad);
      const newRefreshEnc = encryptToken(refreshed.refreshToken, config.tokenEncKey, plan.accountAad);
      const newExpiresAt = new Date(Date.now() + safeExpiresInMs(refreshed.expiresIn, 86_400));
      const newRefreshExpiresAt = new Date(
        Date.now() + safeExpiresInMs(refreshed.refreshExpiresIn, 365 * 86_400)
      );

      // Phase 3: ALWAYS persist rotated TikTok refresh token atomically unless a newer reconnect replaced it
      const updated = await withTransaction(async (client) => {
        await client.query(`SET LOCAL lock_timeout = '15000ms'`);
        await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [lockA, lockB]);
        const upd = await client.query<SocialAccountRow>(
          `UPDATE social_accounts
           SET access_token_enc = $2,
               refresh_token_enc = $3,
               expires_at = $4,
               refresh_expires_at = $5,
               status = 'connected',
               last_error = NULL,
               updated_at = NOW()
           WHERE id = $1
             AND refresh_token_enc IS NOT DISTINCT FROM $6
           RETURNING *`,
          [
            plan.account.id,
            newAccessEnc,
            newRefreshEnc,
            newExpiresAt.toISOString(),
            newRefreshExpiresAt.toISOString(),
            plan.account.refresh_token_enc
          ]
        );
        if (upd.rows[0]) return { row: upd.rows[0], keptNewer: false as const };
        const cur = await client.query<SocialAccountRow>(`SELECT * FROM social_accounts WHERE id = $1`, [
          plan.account.id
        ]);
        return { row: cur.rows[0] ?? null, keptNewer: true as const };
      });
      if (!updated.row) {
        accountDeleted = true;
        throw new Error(`Connected account ${plan.account.id} was disconnected during token update.`);
      }
      if (updated.keptNewer) {
        const freshAad = `${updated.row.platform}:${updated.row.platform_account_id}`;
        return {
          account: updated.row,
          accessToken: decryptToken(updated.row.access_token_enc, config.tokenEncKey, freshAad)
        };
      }
      return { account: updated.row, accessToken: refreshed.accessToken };
    }

    throw new Error(`Unsupported refresh platform: ${plan.account.platform}`);
  } catch (err) {
    if (accountDeleted) throw err;
    const message = err instanceof Error ? err.message : "Token refresh failed.";
    const classification = classifyRefreshFailure(err);
    const targetPlatform = accountForError?.platform ?? "youtube";
    if (classification === "retryable") {
      throw new ProviderError({
        code: err instanceof ProviderError ? err.code : "TOKEN_REFRESH_RETRYABLE",
        message: `Temporary error refreshing ${targetPlatform} token: ${message}`,
        retryable: true,
        httpStatus: err instanceof ProviderError ? err.httpStatus : undefined
      });
    }
    if (accountForError) {
      await markAccountNeedsReconnect(
        accountForError.id,
        message,
        accountForError.refresh_token_enc,
        accountForError.access_token_enc
      ).catch(() => undefined);
    }
    throw new NeedsReconnectError(targetPlatform, message);
  }
}

  const existingInflight = inflightRefreshByAccount.get(accountId);
  const runPromise = existingInflight
    ? existingInflight
    : performRefreshOutsideLock(accountId, options).finally(() => {
        inflightRefreshByAccount.delete(accountId);
      });
  if (!existingInflight) {
    inflightRefreshByAccount.set(accountId, runPromise);
  }
  const result = await runPromise;
  if (options.signal?.aborted) {
    throw new ProviderError({
      code: "LOCK_LOST",
      message: "Job lock lost during token refresh (rotated token was still persisted safely).",
      retryable: false
    });
  }
  return result;
}

export async function markAccountNeedsReconnect(
  accountId: string,
  reason: string,
  expectedRefreshTokenEnc?: string | null,
  expectedAccessTokenEnc?: string | null
): Promise<boolean> {
  if (expectedRefreshTokenEnc !== undefined && expectedAccessTokenEnc !== undefined) {
    const res = await query(
      `UPDATE social_accounts
       SET status = 'needs_reconnect', last_error = $2, updated_at = NOW()
       WHERE id = $1
         AND refresh_token_enc IS NOT DISTINCT FROM $3
         AND access_token_enc IS NOT DISTINCT FROM $4`,
      [accountId, reason, expectedRefreshTokenEnc, expectedAccessTokenEnc]
    );
    return (res.rowCount ?? 0) > 0;
  }
  if (expectedRefreshTokenEnc !== undefined) {
    const res = await query(
      `UPDATE social_accounts
       SET status = 'needs_reconnect', last_error = $2, updated_at = NOW()
       WHERE id = $1
         AND refresh_token_enc IS NOT DISTINCT FROM $3`,
      [accountId, reason, expectedRefreshTokenEnc]
    );
    return (res.rowCount ?? 0) > 0;
  }
  const res = await query(
    `UPDATE social_accounts
     SET status = 'needs_reconnect', last_error = $2, updated_at = NOW()
     WHERE id = $1`,
    [accountId, reason]
  );
  return (res.rowCount ?? 0) > 0;
}

/**
 * Instagram API with Unified Login issues system-user access tokens configured
 * with Expiration: Never — ig_refresh_token is never called for Unified tokens.
 */
export async function refreshExpiringInstagramTokens(): Promise<number> {
  return 0;
}
