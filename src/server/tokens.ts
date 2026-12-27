import { config } from "./config.js";
import { decryptToken, encryptToken } from "./crypto.js";
import { query, withTransaction } from "./db.js";
import type { Platform } from "../shared/types.js";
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
 * Returns a valid decrypted access token for an account.
 * Uses a transactional row lock (SELECT ... FOR UPDATE) so two concurrent
 * operations never race to refresh rotating tokens (especially TikTok).
 */
export async function getValidToken(accountId: string): Promise<{
  account: SocialAccountRow;
  accessToken: string;
}> {
  return withTransaction(async (client) => {
    const res = await client.query<SocialAccountRow>(
      `SELECT * FROM social_accounts WHERE id = $1 FOR UPDATE`,
      [accountId]
    );
    if (res.rowCount === 0) {
      throw new Error(`Connected account ${accountId} was not found.`);
    }
    const account = res.rows[0];
    if (account.status === "needs_reconnect") {
      throw new NeedsReconnectError(
        account.platform,
        account.last_error || `${account.platform} account needs reconnection.`
      );
    }

    const bufferMs = REFRESH_BUFFER_MS[account.platform];
    const expiresAtMs = account.expires_at ? account.expires_at.getTime() : null;
    const isNearExpiry =
      bufferMs > 0 && expiresAtMs !== null && expiresAtMs - Date.now() <= bufferMs;

    const currentAccess = decryptToken(account.access_token_enc, config.tokenEncKey);
    if (!isNearExpiry) {
      return { account, accessToken: currentAccess };
    }

    try {
      if (account.platform === "youtube") {
        if (!account.refresh_token_enc) {
          throw new Error("Missing Google refresh token. Reconnect YouTube.");
        }
        const refreshToken = decryptToken(account.refresh_token_enc, config.tokenEncKey);
        const refreshed = await refreshGoogleToken(refreshToken);
        const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey);
        const newRefreshEnc = refreshed.refreshToken
          ? encryptToken(refreshed.refreshToken, config.tokenEncKey)
          : account.refresh_token_enc;
        const newExpiresAt = new Date(Date.now() + refreshed.expiresIn * 1000);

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
        return { account: updated.rows[0], accessToken: refreshed.accessToken };
      }

      if (account.platform === "instagram") {
        const refreshed = await refreshInstagramLongLivedToken(currentAccess);
        const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey);
        const newExpiresAt = new Date(Date.now() + refreshed.expiresIn * 1000);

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
        return { account: updated.rows[0], accessToken: refreshed.accessToken };
      }

      if (account.platform === "tiktok") {
        if (!account.refresh_token_enc) {
          throw new Error("Missing TikTok refresh token. Reconnect TikTok.");
        }
        const refreshToken = decryptToken(account.refresh_token_enc, config.tokenEncKey);
        const refreshed = await refreshTikTokToken(refreshToken);
        const newAccessEnc = encryptToken(refreshed.accessToken, config.tokenEncKey);
        // Save rotated refresh token every single time per TikTok OAuth rules
        const newRefreshEnc = encryptToken(refreshed.refreshToken, config.tokenEncKey);
        const newExpiresAt = new Date(Date.now() + refreshed.expiresIn * 1000);
        const newRefreshExpiresAt = new Date(Date.now() + refreshed.refreshExpiresIn * 1000);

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
        return { account: updated.rows[0], accessToken: refreshed.accessToken };
      }

      return { account, accessToken: currentAccess };
    } catch (err) {
      const message = err instanceof Error ? err.message : "Token refresh failed.";
      await client.query(
        `UPDATE social_accounts
         SET status = 'needs_reconnect', last_error = $2, updated_at = NOW()
         WHERE id = $1`,
        [account.id, message]
      );
      throw new NeedsReconnectError(account.platform, message);
    }
  });
}

export async function markAccountNeedsReconnect(accountId: string, reason: string): Promise<void> {
  await query(
    `UPDATE social_accounts
     SET status = 'needs_reconnect', last_error = $2, updated_at = NOW()
     WHERE id = $1`,
    [accountId, reason]
  );
}
