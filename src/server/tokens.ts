import { config } from "./config.js";
import { decryptToken, encryptToken } from "./crypto.js";
import { query, withTransaction } from "./db.js";
import type { Platform } from "../shared/types.js";
import { ProviderError } from "./providers/types.js";
import { refreshGoogleToken } from "./providers/youtube.js";
import { refreshInstagramLongLivedToken } from "./providers/instagram.js";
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

const REFRESH_BUFFER_MS: Record<Platform, number> = {
  youtube: 5 * 60 * 1000, // 5 min before expiry
  tiktok: 10 * 60 * 1000, // 10 min before expiry
  instagram: 7 * 24 * 60 * 60 * 1000, // Refresh IG 60-day token within 7 days of expiry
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
    if (
      err.code.endsWith("_REFRESH_BAD_JSON") ||
      err.code.endsWith("_REFRESH_INVALID_SHAPE")
    ) {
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

/**
 * Returns a valid decrypted access token for an account.
 * - Uses pg_advisory_xact_lock during refresh so rotating tokens (TikTok) never race.
 * - Pass staleAccessToken when force-refreshing after a 401 so a second caller does
 *   not double-rotate a token that another caller already refreshed.
 * - Commits `needs_reconnect` OUTSIDE any rolled-back transaction so permanent auth
 *   failures stop retrying immediately.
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
    isNearExpiry || (Boolean(options.forceRefresh) && initialAccount.platform !== "facebook");

  if (!shouldRefresh) {
    try {
      const currentAccess = decryptToken(initialAccount.access_token_enc, config.tokenEncKey);
      return { account: initialAccount, accessToken: currentAccess };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Stored token could not be decrypted.";
      await markAccountNeedsReconnect(initialAccount.id, msg).catch(() => undefined);
      throw new NeedsReconnectError(initialAccount.platform, msg);
    }
  }

  const [lockA, lockB] = advisoryLockKeyForAccount(accountId);
  let accountForError: SocialAccountRow = initialAccount;
  let accountDeleted = false;

  try {
    return await withTransaction(async (client) => {
      // Serialize concurrent refreshes for this account; auto-released on COMMIT/ROLLBACK
      await client.query(`SELECT pg_advisory_xact_lock($1, $2)`, [lockA, lockB]);

      const res = await client.query<SocialAccountRow>(
        `SELECT * FROM social_accounts WHERE id = $1`,
        [accountId]
      );
      if (res.rowCount === 0 || !res.rows[0]) {
        accountDeleted = true;
        throw new Error(`Connected account ${accountId} was disconnected during token refresh.`);
      }
      const account = res.rows[0];
      accountForError = account;

      if (account.status === "needs_reconnect") {
        throw new NeedsReconnectError(
          account.platform,
          account.last_error || `${account.platform} account needs reconnection.`
        );
      }

      const currentAccess = decryptToken(account.access_token_enc, config.tokenEncKey);

      // If another caller already rotated this token while we waited for the lock, reuse it!
      if (
        options.forceRefresh &&
        options.staleAccessToken &&
        currentAccess !== options.staleAccessToken
      ) {
        return { account, accessToken: currentAccess };
      }

      const freshBuffer = REFRESH_BUFFER_MS[account.platform];
      const freshExp = account.expires_at ? account.expires_at.getTime() : null;
      const stillNeedsRefresh =
        Boolean(options.forceRefresh) ||
        (freshBuffer > 0 && freshExp !== null && freshExp - Date.now() <= freshBuffer);

      if (!stillNeedsRefresh || account.platform === "facebook") {
        return { account, accessToken: currentAccess };
      }

      if (account.platform === "youtube") {
        if (!account.refresh_token_enc) {
          throw new NeedsReconnectError("youtube", "Missing Google refresh token. Reconnect YouTube.");
        }
        const refreshToken = decryptToken(account.refresh_token_enc, config.tokenEncKey);
        const refreshed = await refreshGoogleToken(refreshToken, fetch, options.signal);
        const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey);
        const newRefreshEnc = refreshed.refreshToken
          ? encryptToken(refreshed.refreshToken, config.tokenEncKey)
          : account.refresh_token_enc;
        const newExpiresAt = new Date(Date.now() + safeExpiresInMs(refreshed.expiresIn, 3600));

        const updated = await client.query<SocialAccountRow>(
          `UPDATE social_accounts
           SET access_token_enc = $2,
               refresh_token_enc = $3,
               expires_at = $4,
               status = 'connected',
               last_error = NULL,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [account.id, newAccessEnc, newRefreshEnc, newExpiresAt.toISOString()]
        );
        if (!updated.rows[0]) {
          accountDeleted = true;
          throw new Error(`Connected account ${account.id} was disconnected during token update.`);
        }
        return { account: updated.rows[0], accessToken: refreshed.accessToken };
      }

      if (account.platform === "instagram") {
        const refreshed = await refreshInstagramLongLivedToken(currentAccess, fetch, options.signal);
        const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey);
        const newExpiresAt = new Date(Date.now() + safeExpiresInMs(refreshed.expiresIn, 60 * 86_400));

        const updated = await client.query<SocialAccountRow>(
          `UPDATE social_accounts
           SET access_token_enc = $2,
               expires_at = $3,
               status = 'connected',
               last_error = NULL,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [account.id, newAccessEnc, newExpiresAt.toISOString()]
        );
        if (!updated.rows[0]) {
          accountDeleted = true;
          throw new Error(`Connected account ${account.id} was disconnected during token update.`);
        }
        return { account: updated.rows[0], accessToken: refreshed.accessToken };
      }

      if (account.platform === "tiktok") {
        if (!account.refresh_token_enc) {
          throw new NeedsReconnectError("tiktok", "Missing TikTok refresh token. Reconnect TikTok.");
        }
        const refreshToken = decryptToken(account.refresh_token_enc, config.tokenEncKey);
        const refreshed = await refreshTikTokToken(refreshToken, fetch, options.signal);
        const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey);
        const newRefreshEnc = encryptToken(refreshed.refreshToken, config.tokenEncKey);
        const newExpiresAt = new Date(Date.now() + safeExpiresInMs(refreshed.expiresIn, 86_400));
        const newRefreshExpiresAt = new Date(
          Date.now() + safeExpiresInMs(refreshed.refreshExpiresIn, 365 * 86_400)
        );

        const updated = await client.query<SocialAccountRow>(
          `UPDATE social_accounts
           SET access_token_enc = $2,
               refresh_token_enc = $3,
               expires_at = $4,
               refresh_expires_at = $5,
               status = 'connected',
               last_error = NULL,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            account.id,
            newAccessEnc,
            newRefreshEnc,
            newExpiresAt.toISOString(),
            newRefreshExpiresAt.toISOString()
          ]
        );
        if (!updated.rows[0]) {
          accountDeleted = true;
          throw new Error(`Connected account ${account.id} was disconnected during token update.`);
        }
        return { account: updated.rows[0], accessToken: refreshed.accessToken };
      }

      return { account, accessToken: currentAccess };
    });
  } catch (err) {
    if (accountDeleted) {
      throw err;
    }
    if (options.signal?.aborted) {
      throw new ProviderError({
        code: "LOCK_LOST",
        message: "Job lock lost during token refresh.",
        retryable: false
      });
    }
    const message = err instanceof Error ? err.message : "Token refresh failed.";
    const classification = classifyRefreshFailure(err);
    if (classification === "retryable") {
      throw new ProviderError({
        code: err instanceof ProviderError ? err.code : "TOKEN_REFRESH_RETRYABLE",
        message: `Temporary error refreshing ${accountForError.platform} token: ${message}`,
        retryable: true,
        httpStatus: err instanceof ProviderError ? err.httpStatus : undefined
      });
    }
    // Commit needs_reconnect OUTSIDE the rolled-back transaction so it always persists
    await markAccountNeedsReconnect(accountForError.id, message).catch(() => undefined);
    throw new NeedsReconnectError(accountForError.platform, message);
  }
}

export async function markAccountNeedsReconnect(accountId: string, reason: string): Promise<void> {
  await query(
    `UPDATE social_accounts
     SET status = 'needs_reconnect', last_error = $2, updated_at = NOW()
     WHERE id = $1`,
    [accountId, reason]
  );
}

/**
 * Proactively refreshes connected Instagram long-lived tokens expiring within 7 days
 * so idle accounts don't silently lose access after 60 days.
 */
export async function refreshExpiringInstagramTokens(): Promise<number> {
  const res = await query<{ id: string }>(
    `SELECT id FROM social_accounts
     WHERE platform = 'instagram'
       AND status = 'connected'
       AND expires_at IS NOT NULL
       AND expires_at <= NOW() + interval '7 days'`
  );
  let refreshed = 0;
  for (const row of res.rows) {
    try {
      await getValidToken(row.id);
      refreshed++;
    } catch {
      // Permanent errors already persisted needs_reconnect; transient will retry next tick
    }
  }
  return refreshed;
}
