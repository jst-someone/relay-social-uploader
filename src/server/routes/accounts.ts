import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { decryptToken } from "../crypto.js";
import { query } from "../db.js";
import { requireAuth } from "../auth.js";
import { revokeGoogleToken } from "../providers/youtube.js";
import { queryTikTokCreatorInfo } from "../providers/tiktok.js";
import { getValidToken } from "../tokens.js";
import type { SocialAccountDTO } from "../../shared/types.js";

export const accountsRouter = Router();
accountsRouter.use(requireAuth);

interface AccountDbRow {
  id: string;
  platform: SocialAccountDTO["platform"];
  platform_account_id: string;
  name: string;
  username: string | null;
  avatar_url: string | null;
  status: SocialAccountDTO["status"];
  default_ai_generated: boolean;
  expires_at: Date | null;
  refresh_expires_at: Date | null;
  has_refresh_token?: boolean;
  scopes: string | null;
  last_error: string | null;
  last_verified_at: Date | null;
  updated_at: Date;
}

function toDto(row: AccountDbRow): SocialAccountDTO {
  return {
    id: row.id,
    platform: row.platform,
    platformAccountId: row.platform_account_id,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    status: row.status,
    defaultAiGenerated: Boolean(row.default_ai_generated),
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    refreshExpiresAt: row.refresh_expires_at ? row.refresh_expires_at.toISOString() : null,
    hasRefreshToken: row.has_refresh_token,
    scopes: row.scopes,
    lastError: row.last_error,
    lastVerifiedAt: row.last_verified_at ? row.last_verified_at.toISOString() : null,
    updatedAt: row.updated_at.toISOString()
  };
}

accountsRouter.get("/", async (_req, res) => {
  const result = await query<AccountDbRow>(
    `SELECT id, platform, platform_account_id, name, username, avatar_url,
            status, default_ai_generated, expires_at, refresh_expires_at,
            (refresh_token_enc IS NOT NULL) AS has_refresh_token,
            scopes, last_error, last_verified_at, updated_at
     FROM social_accounts
     ORDER BY platform ASC, updated_at DESC`
  );
  res.json({ accounts: result.rows.map(toDto) });
});

const patchAccountSchema = z.object({
  defaultAiGenerated: z.boolean()
});

accountsRouter.patch("/:id", async (req, res) => {
  const parsed = patchAccountSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Provide defaultAiGenerated boolean." });
    return;
  }
  const updated = await query(
    `UPDATE social_accounts SET default_ai_generated = $2, updated_at = NOW() WHERE id = $1 RETURNING id`,
    [String(req.params.id), parsed.data.defaultAiGenerated]
  );
  if (updated.rowCount === 0) {
    res.status(404).json({ error: "Account not found." });
    return;
  }
  res.json({ ok: true });
});

accountsRouter.get("/:id/tiktok-creator-info", async (req, res) => {
  try {
    const { account, accessToken } = await getValidToken(String(req.params.id));
    if (account.platform !== "tiktok") {
      res.status(400).json({ error: "Account is not a TikTok connection." });
      return;
    }
    const info = await queryTikTokCreatorInfo(accessToken);
    res.json(info);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : "Failed to query TikTok creator info."
    });
  }
});

export interface AccountConnectionTestResult {
  ok: boolean;
  detail?: string;
  quotaNote?: string | null;
  error?: string;
  needsReconnect?: boolean;
}

export async function verifyAccountConnection(
  account: { platform: SocialAccountDTO["platform"]; platform_account_id: string },
  accessToken: string,
  fetchFn: typeof fetch = fetch
): Promise<AccountConnectionTestResult> {
  const { fetchTextWithTimeout } = await import("../http.js");
  if (account.platform === "youtube") {
    const { res, text } = await fetchTextWithTimeout(
      "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true",
      { headers: { Authorization: `Bearer ${accessToken}` } },
      15_000,
      fetchFn
    );
    if (!res.ok) {
      return {
        ok: false,
        needsReconnect: res.status === 401 || res.status === 403,
        error: `YouTube API returned HTTP ${res.status}: ${text.slice(0, 200)}`
      };
    }
    let title = "YouTube channel";
    try {
      const parsed = JSON.parse(text) as { items?: Array<{ snippet?: { title?: string } }> };
      if (parsed.items?.[0]?.snippet?.title) title = parsed.items[0].snippet.title;
    } catch {
      // ignore parse fallback
    }
    return {
      ok: true,
      detail: `Verified channel: ${title}`,
      quotaNote:
        "YouTube Data API v3 does not expose remaining daily quota via API (this check used 1 unit of your project's 10,000 units/day default)."
    };
  }

  if (account.platform === "instagram") {
    const { res, text } = await fetchTextWithTimeout(
      `https://graph.facebook.com/${config.instagram.graphVersion}/${encodeURIComponent(account.platform_account_id)}?fields=id,username`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      15_000,
      fetchFn
    );
    if (!res.ok) {
      return {
        ok: false,
        needsReconnect: res.status === 401 || res.status === 400,
        error: `Instagram Graph API returned HTTP ${res.status}: ${text.slice(0, 200)}`
      };
    }
    let handle = account.platform_account_id;
    try {
      const parsed = JSON.parse(text) as { username?: string };
      if (parsed.username) handle = `@${parsed.username}`;
    } catch {
      // ignore parse fallback
    }
    return { ok: true, detail: `Verified Instagram account: ${handle}`, quotaNote: null };
  }

  if (account.platform === "facebook") {
    const { res, text } = await fetchTextWithTimeout(
      `https://graph.facebook.com/${config.facebook.graphVersion}/${encodeURIComponent(account.platform_account_id)}?fields=id,name`,
      { headers: { Authorization: `Bearer ${accessToken}` } },
      15_000,
      fetchFn
    );
    if (!res.ok) {
      return {
        ok: false,
        needsReconnect: res.status === 401 || res.status === 400,
        error: `Facebook Graph API returned HTTP ${res.status}: ${text.slice(0, 200)}`
      };
    }
    let pageName = account.platform_account_id;
    try {
      const parsed = JSON.parse(text) as { name?: string };
      if (parsed.name) pageName = parsed.name;
    } catch {
      // ignore parse fallback
    }
    return { ok: true, detail: `Verified Facebook Page: ${pageName}`, quotaNote: null };
  }

  // TikTok lightweight profile check
  const { res, text } = await fetchTextWithTimeout(
    "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name",
    { headers: { Authorization: `Bearer ${accessToken}` } },
    15_000,
    fetchFn
  );
  if (!res.ok) {
    return {
      ok: false,
      needsReconnect: res.status === 401,
      error: `TikTok API returned HTTP ${res.status}: ${text.slice(0, 200)}`
    };
  }
  return { ok: true, detail: "Verified TikTok connection", quotaNote: null };
}

accountsRouter.post("/:id/test", async (req, res) => {
  const id = String(req.params.id);
  try {
    const { account, accessToken } = await getValidToken(id);
    const result = await verifyAccountConnection(account, accessToken);
    if (result.ok) {
      const upd = await query<{ last_verified_at: Date }>(
        `UPDATE social_accounts
         SET status = 'connected', last_error = NULL, last_verified_at = NOW(), updated_at = NOW()
         WHERE id = $1
         RETURNING last_verified_at`,
        [id]
      );
      res.json({
        ok: true,
        detail: result.detail,
        quotaNote: result.quotaNote ?? null,
        lastVerifiedAt: upd.rows[0]?.last_verified_at?.toISOString() ?? new Date().toISOString()
      });
      return;
    }
    if (result.needsReconnect) {
      await query(
        `UPDATE social_accounts SET status = 'needs_reconnect', last_error = $2, updated_at = NOW() WHERE id = $1`,
        [id, result.error ?? "Connection test failed."]
      ).catch(() => undefined);
    }
    res.json({
      ok: false,
      error: result.error ?? "Connection test failed.",
      needsReconnect: Boolean(result.needsReconnect)
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Connection test failed.";
    const needsReconnect = err instanceof Error && err.name === "NeedsReconnectError";
    res.json({ ok: false, error: msg, needsReconnect });
  }
});

accountsRouter.post("/:id/disconnect", async (req, res) => {
  const id = String(req.params.id);
  const confirmHistoryDelete = req.query.confirmHistoryDelete === "1";

  const { withTransaction } = await import("../db.js");
  const preOutcome = await withTransaction(async (client) => {
    const preCheck = await client.query<{
      id: string;
      platform: string;
      platform_account_id: string;
      access_token_enc: string;
      refresh_token_enc: string | null;
    }>(
      `SELECT id, platform, platform_account_id, access_token_enc, refresh_token_enc
       FROM social_accounts WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (preCheck.rowCount === 0) return { status: "not_found" as const };
    const active = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM platform_posts
       WHERE social_account_id = $1
         AND (
           status IN ('queued', 'scheduled', 'uploading', 'processing', 'paused')
           OR (locked_at IS NOT NULL AND locked_at >= NOW() - interval '6 minutes')
         )`,
      [id]
    );
    if (Number(active.rows[0]?.cnt ?? 0) > 0) {
      return { status: "busy" as const };
    }
    const hist = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM platform_posts WHERE social_account_id = $1`,
      [id]
    );
    const historyCount = Number(hist.rows[0]?.cnt ?? 0);
    if (historyCount > 0 && !confirmHistoryDelete) {
      return { status: "needs_history_confirm" as const, historyCount };
    }
    return { status: "ok" as const, row: preCheck.rows[0] };
  });

  if (preOutcome.status === "not_found") {
    res.status(404).json({ error: "Account not found." });
    return;
  }
  if (preOutcome.status === "busy") {
    res.status(409).json({
      error: "Cannot disconnect while posts are queued, scheduled, paused, or uploading on this account. Cancel or wait for them to finish first."
    });
    return;
  }
  if (preOutcome.status === "needs_history_confirm") {
    res.status(409).json({
      code: "CONFIRM_HISTORY_DELETE",
      historyCount: preOutcome.historyCount,
      error: `Disconnecting will permanently delete ${preOutcome.historyCount} post history record(s) for this account. Pass confirmHistoryDelete=1 after confirming.`
    });
    return;
  }

  // Attempt remote revocation BEFORE deleting local credentials (only after busy & history checks passed)
  const preRow = preOutcome.row;
  const tokenAad = `${preRow.platform}:${preRow.platform_account_id}`;
  let revokeWarning: string | undefined;
  if (preRow.platform === "youtube") {
    try {
      const tokenToRevoke = preRow.refresh_token_enc
        ? decryptToken(preRow.refresh_token_enc, config.tokenEncKey, tokenAad)
        : decryptToken(preRow.access_token_enc, config.tokenEncKey, tokenAad);
      await revokeGoogleToken(tokenToRevoke);
    } catch (err) {
      revokeWarning = "Google token revocation failed — revoke access manually in your Google Account if needed.";
      console.warn("[accounts] Google revoke warning:", err instanceof Error ? err.message : err);
    }
  } else if (preRow.platform === "tiktok") {
    try {
      const { fetchTextWithTimeout } = await import("../http.js");
      const token = decryptToken(preRow.access_token_enc, config.tokenEncKey, tokenAad);
      const { res: revRes, text: revText } = await fetchTextWithTimeout(
        "https://open.tiktokapis.com/v2/oauth/revoke/",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            client_key: config.tiktok.clientKey,
            client_secret: config.tiktok.clientSecret,
            token
          })
        },
        15_000
      );
      if (!revRes.ok) {
        revokeWarning = `TikTok revoke returned HTTP ${revRes.status}.`;
        console.warn(`[accounts] TikTok revoke returned ${revRes.status}: ${revText.slice(0, 200)}`);
      } else if (revText.trim()) {
        try {
          const parsed = JSON.parse(revText) as {
            error?: string | { code?: string; message?: string };
            error_description?: string;
          };
          const errCode =
            typeof parsed.error === "string"
              ? parsed.error
              : parsed.error?.code && parsed.error.code !== "ok"
              ? parsed.error.code
              : null;
          if (errCode) {
            revokeWarning = `TikTok revoke reported "${errCode}" — revoke access in TikTok Security settings if needed.`;
            console.warn(`[accounts] TikTok revoke error body: ${errCode}`);
          }
        } catch {
          // empty or non-JSON 200 response is fine
        }
      }
    } catch (err) {
      revokeWarning = "TikTok token revocation failed — revoke access in TikTok Security settings if needed.";
      console.warn("[accounts] TikTok revoke warning:", err instanceof Error ? err.message : err);
    }
  } else if (preRow.platform === "facebook" || preRow.platform === "instagram") {
    revokeWarning =
      "Meta does not revoke Page/SUAT tokens via this disconnect action. Remove Relay Studio in Meta Business Integrations if you want to revoke access remotely.";
  }

  const outcome = await withTransaction(async (client) => {
    const existing = await client.query<{ id: string }>(
      `SELECT id FROM social_accounts WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (existing.rowCount === 0) return { status: "not_found" as const };

    const active = await client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM platform_posts
       WHERE social_account_id = $1
         AND (
           status IN ('queued', 'scheduled', 'uploading', 'processing', 'paused')
           OR (locked_at IS NOT NULL AND locked_at >= NOW() - interval '6 minutes')
         )`,
      [id]
    );
    if (Number(active.rows[0]?.cnt ?? 0) > 0) {
      return { status: "busy" as const };
    }

    await client.query(
      `UPDATE automation_rules
       SET account_ids = array_remove(account_ids, $1::uuid), updated_at = NOW()
       WHERE $1::uuid = ANY(account_ids)`,
      [id]
    );
    await client.query(`DELETE FROM social_accounts WHERE id = $1`, [id]);
    return { status: "deleted" as const };
  });

  if (outcome.status === "not_found") {
    res.status(404).json({ error: "Account not found." });
    return;
  }
  if (outcome.status === "busy") {
    res.status(409).json({
      error: "An upload is currently running on this account. Wait for it to finish before disconnecting."
    });
    return;
  }

  res.json({ ok: true, ...(revokeWarning ? { warning: revokeWarning } : {}) });
});
