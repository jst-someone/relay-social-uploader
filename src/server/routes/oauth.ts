import { Router } from "express";
import { z } from "zod";
import { getSessionFromRequest, requireAuth } from "../auth.js";
import { config, isProviderConfigured } from "../config.js";
import { decryptToken, encryptToken, pkceChallenge, randomToken, sha256Hex, timingSafeEqualStr } from "../crypto.js";
import { query } from "../db.js";
import type { OAuthProvider, PendingFacebookPage } from "../../shared/types.js";
import {
  buildGoogleAuthUrl,
  exchangeGoogleCode,
  fetchYouTubeChannel
} from "../providers/youtube.js";
import {
  buildInstagramAuthUrl,
  exchangeInstagramCode,
  fetchInstagramAccounts,
  INSTAGRAM_SCOPES
} from "../providers/instagram.js";
import {
  buildFacebookAuthUrl,
  exchangeFacebookCode,
  FACEBOOK_SCOPES,
  fetchFacebookPagesDetailed,
  type FacebookPageRecord
} from "../providers/facebook.js";
import {
  buildTikTokAuthUrl,
  exchangeTikTokCode,
  fetchTikTokUser
} from "../providers/tiktok.js";

export const oauthRouter = Router();

const VALID_PROVIDERS = new Set<OAuthProvider>(["google", "facebook", "instagram", "tiktok"]);
const STATE_TTL_MS = 10 * 60 * 1000;

function redirectWithResult(
  res: import("express").Response,
  params: Record<string, string>
): void {
  const qs = new URLSearchParams(params).toString();
  res.redirect(`/connections?${qs}`);
}

function safeFutureDate(rawSeconds: unknown, fallbackSeconds: number): Date {
  const n = Number(rawSeconds);
  const secs = Number.isFinite(n) && n > 0 ? Math.min(n, 365 * 86_400 * 5) : fallbackSeconds;
  return new Date(Date.now() + secs * 1000);
}

async function upsertAccount(
  input: {
    platform: "youtube" | "instagram" | "facebook" | "tiktok";
    platformAccountId: string;
    name: string;
    username: string | null;
    avatarUrl: string | null;
    accessToken: string;
    refreshToken: string | null;
    expiresAt: Date | null;
    refreshExpiresAt: Date | null;
    scopes: string;
  },
  txClient?: { query: typeof query }
): Promise<void> {
  const aad = `${input.platform}:${input.platformAccountId}`;
  const accessEnc = encryptToken(input.accessToken, config.tokenEncKey, aad);
  const refreshEnc = input.refreshToken
    ? encryptToken(input.refreshToken, config.tokenEncKey, aad)
    : null;

  const execQuery = txClient ? txClient.query.bind(txClient) : query;
  await execQuery(
    `INSERT INTO social_accounts (
       platform, platform_account_id, name, username, avatar_url,
       access_token_enc, refresh_token_enc, expires_at, refresh_expires_at,
       scopes, status, last_error, updated_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'connected',NULL,NOW())
     ON CONFLICT (platform, platform_account_id)
     DO UPDATE SET
       name = EXCLUDED.name,
       username = EXCLUDED.username,
       avatar_url = EXCLUDED.avatar_url,
       access_token_enc = EXCLUDED.access_token_enc,
       refresh_token_enc = CASE
         WHEN EXCLUDED.refresh_token_enc IS NOT NULL THEN EXCLUDED.refresh_token_enc
         WHEN EXCLUDED.platform IN ('facebook', 'instagram') THEN NULL
         ELSE social_accounts.refresh_token_enc
       END,
       expires_at = EXCLUDED.expires_at,
       refresh_expires_at = CASE
         WHEN EXCLUDED.refresh_expires_at IS NOT NULL THEN EXCLUDED.refresh_expires_at
         WHEN EXCLUDED.platform IN ('facebook', 'instagram') THEN NULL
         ELSE social_accounts.refresh_expires_at
       END,
       scopes = EXCLUDED.scopes,
       status = 'connected',
       last_error = NULL,
       updated_at = NOW()`,
    [
      input.platform,
      input.platformAccountId,
      input.name,
      input.username,
      input.avatarUrl,
      accessEnc,
      refreshEnc,
      input.expiresAt ? input.expiresAt.toISOString() : null,
      input.refreshExpiresAt ? input.refreshExpiresAt.toISOString() : null,
      input.scopes
    ]
  );
}

// Start OAuth flow (session required)
oauthRouter.get("/:provider/start", requireAuth, async (req, res) => {
  const provider = String(req.params.provider) as OAuthProvider;
  if (!VALID_PROVIDERS.has(provider)) {
    res.status(404).json({ error: "Unknown OAuth provider." });
    return;
  }
  if (!isProviderConfigured(provider)) {
    redirectWithResult(res, {
      error: `${provider} credentials are not configured on the server yet.`
    });
    return;
  }

  const rawState = randomToken(32);
  const stateHash = sha256Hex(rawState);
  const codeVerifier = provider === "tiktok" ? randomToken(48) : null;
  const expiresAt = new Date(Date.now() + STATE_TTL_MS);

  await query(
    `INSERT INTO oauth_states (state_hash, provider, session_id_hash, code_verifier, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [stateHash, provider, req.session!.idHash, codeVerifier, expiresAt.toISOString()]
  );
  void query(`DELETE FROM oauth_states WHERE expires_at < NOW()`).catch(() => undefined);
  void query(`DELETE FROM pending_fb_selections WHERE expires_at < NOW()`).catch(() => undefined);

  if (provider === "google") {
    res.redirect(buildGoogleAuthUrl(rawState));
  } else if (provider === "instagram") {
    res.redirect(buildInstagramAuthUrl(rawState));
  } else if (provider === "facebook") {
    res.redirect(buildFacebookAuthUrl(rawState));
  } else {
    res.redirect(buildTikTokAuthUrl(rawState, pkceChallenge(codeVerifier!)));
  }
});

// OAuth callback (authenticated by cryptographic state check)
oauthRouter.get("/:provider/callback", async (req, res) => {
  const provider = String(req.params.provider) as OAuthProvider;
  if (!VALID_PROVIDERS.has(provider)) {
    res.status(404).send("Unknown provider.");
    return;
  }

  const errorParam = req.query.error_description || req.query.error;
  if (typeof errorParam === "string" && errorParam.length > 0) {
    redirectWithResult(res, { error: `${provider}: ${errorParam}` });
    return;
  }

  const rawState = req.query.state;
  const code = req.query.code;
  if (typeof rawState !== "string" || typeof code !== "string" || !rawState || !code) {
    redirectWithResult(res, { error: "Missing OAuth code or state parameter." });
    return;
  }

  const stateHash = sha256Hex(rawState);
  const stateRes = await query<{
    state_hash: string;
    provider: OAuthProvider;
    session_id_hash: string;
    code_verifier: string | null;
  }>(
    `DELETE FROM oauth_states
     WHERE state_hash = $1 AND provider = $2 AND expires_at > NOW()
     RETURNING state_hash, provider, session_id_hash, code_verifier`,
    [stateHash, provider]
  );

  if (stateRes.rowCount === 0) {
    redirectWithResult(res, { error: "OAuth state is invalid or expired. Please try connecting again." });
    return;
  }

  const stateRow = stateRes.rows[0];
  const currentSession = await getSessionFromRequest(req);
  if (
    !currentSession ||
    !timingSafeEqualStr(stateRow.session_id_hash, currentSession.idHash)
  ) {
    redirectWithResult(res, {
      error: "OAuth session mismatch. Please sign in and start connecting again."
    });
    return;
  }

  try {
    if (provider === "google") {
      const tokens = await exchangeGoogleCode(code);
      const channel = await fetchYouTubeChannel(tokens.accessToken);
      await upsertAccount({
        platform: "youtube",
        platformAccountId: channel.id,
        name: channel.name,
        username: channel.username,
        avatarUrl: channel.avatarUrl,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: safeFutureDate(tokens.expiresIn, 3600),
        refreshExpiresAt: null,
        scopes: tokens.scopes
      });
      redirectWithResult(res, { connected: "youtube" });
      return;
    }

    if (provider === "instagram") {
      // Instagram API with Unified Login (Facebook Login for Business + config_id)
      const cleanCode = code.replace(/#_$/, "").trim();
      const tokens = await exchangeInstagramCode(cleanCode);
      const igAccounts = await fetchInstagramAccounts(tokens.accessToken);
      if (igAccounts.length === 0) {
        redirectWithResult(res, {
          error:
            "No Instagram professional accounts were shared during Unified Login. Ensure the Instagram account is a Business/Creator account inside your Meta business portfolio and selected in the login dialog."
        });
        return;
      }

      const expiresAt = tokens.expiresIn ? safeFutureDate(tokens.expiresIn, 60 * 86_400) : null;
      if (igAccounts.length === 1) {
        const acct = igAccounts[0];
        await upsertAccount({
          platform: "instagram",
          platformAccountId: acct.id,
          name: acct.name,
          username: acct.username,
          avatarUrl: acct.avatarUrl,
          accessToken: tokens.accessToken,
          refreshToken: null,
          expiresAt,
          refreshExpiresAt: null,
          scopes: INSTAGRAM_SCOPES.join(",")
        });
        redirectWithResult(res, { connected: "instagram" });
        return;
      }

      // Multiple IG accounts granted: reuse pending_fb_selections (no DB schema migration needed)
      // with a platform marker inside each JSON entry to isolate from Facebook Page selections.
      const encAccounts = igAccounts.map((a) => ({
        platform: "instagram",
        id: a.id,
        name: a.name,
        username: a.username,
        avatarUrl: a.avatarUrl,
        accessTokenEnc: encryptToken(tokens.accessToken, config.tokenEncKey, `pending:instagram:${a.id}`)
      }));
      const pickRes = await query<{ id: string }>(
        `INSERT INTO pending_fb_selections (session_id_hash, user_token_enc, user_expires_at, pages_json, expires_at)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         RETURNING id`,
        [
          stateRow.session_id_hash,
          encryptToken(tokens.accessToken, config.tokenEncKey, "pending:instagram:user"),
          expiresAt ? expiresAt.toISOString() : null,
          JSON.stringify(encAccounts),
          new Date(Date.now() + STATE_TTL_MS).toISOString()
        ]
      );
      redirectWithResult(res, { pickInstagramAccount: pickRes.rows[0].id });
      return;
    }

    if (provider === "tiktok") {
      const tokens = await exchangeTikTokCode(code, stateRow.code_verifier);
      const user = await fetchTikTokUser(tokens.accessToken);
      await upsertAccount({
        platform: "tiktok",
        platformAccountId: user.id,
        name: user.name,
        username: user.username,
        avatarUrl: user.avatarUrl,
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        expiresAt: safeFutureDate(tokens.expiresIn, 86_400),
        refreshExpiresAt: safeFutureDate(tokens.refreshExpiresIn, 365 * 86_400),
        scopes: tokens.scopes
      });
      redirectWithResult(res, { connected: "tiktok" });
      return;
    }

    // Facebook Page flow
    const fb = await exchangeFacebookCode(code);
    const { pages, diagnostics } = await fetchFacebookPagesDetailed(fb.userAccessToken);
    if (pages.length === 0) {
      let errorMsg: string;
      if (diagnostics.uniqueDiscovered === 0) {
        errorMsg =
          "Meta returned 0 Facebook Pages (checked /me/accounts, granted token targets, and Business Portfolios). " +
          "Confirm you selected your Page on the consent screen and added business_management in Meta App Dashboard → Permissions and features.";
      } else if (diagnostics.droppedMissingToken > 0 && diagnostics.droppedMissingTask === 0) {
        errorMsg =
          `Meta returned ${diagnostics.uniqueDiscovered} Facebook Page(s), but none included a usable Page access token. ` +
          "Assign yourself Full Control (or Manage/Create Content) on the Page in Business Portfolio and reconnect.";
      } else if (diagnostics.droppedMissingTask > 0 && diagnostics.droppedMissingToken === 0) {
        errorMsg =
          `Meta returned ${diagnostics.uniqueDiscovered} Facebook Page(s), but none have the MANAGE or CREATE_CONTENT task required to publish Reels.`;
      } else {
        errorMsg =
          `Meta returned ${diagnostics.uniqueDiscovered} Facebook Page(s), but none were usable ` +
          `(${diagnostics.droppedMissingToken} missing Page token, ${diagnostics.droppedMissingTask} missing MANAGE/CREATE_CONTENT task).`;
      }
      redirectWithResult(res, { error: errorMsg });
      return;
    }

    if (pages.length === 1) {
      const page = pages[0];
      await upsertAccount({
        platform: "facebook",
        platformAccountId: page.id,
        name: page.name,
        username: page.category ?? null,
        avatarUrl: page.pictureUrl ?? null,
        accessToken: page.accessToken,
        refreshToken: null,
        expiresAt: null, // Page token minted from long-lived user token
        refreshExpiresAt: null,
        scopes: FACEBOOK_SCOPES.join(",")
      });
      redirectWithResult(res, { connected: "facebook" });
      return;
    }

    // Multiple pages: store encrypted page list briefly so user can pick one on Connections
    const encPages = pages.map((p) => ({
      platform: "facebook",
      id: p.id,
      name: p.name,
      category: p.category,
      pictureUrl: p.pictureUrl ?? null,
      accessTokenEnc: encryptToken(p.accessToken, config.tokenEncKey, `pending:facebook:${p.id}`)
    }));

    const pickRes = await query<{ id: string }>(
      `INSERT INTO pending_fb_selections (session_id_hash, user_token_enc, user_expires_at, pages_json, expires_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING id`,
      [
        stateRow.session_id_hash,
        encryptToken(fb.userAccessToken, config.tokenEncKey, "pending:facebook:user"),
        fb.expiresIn ? new Date(Date.now() + fb.expiresIn * 1000).toISOString() : null,
        JSON.stringify(encPages),
        new Date(Date.now() + STATE_TTL_MS).toISOString()
      ]
    );

    redirectWithResult(res, { pickFacebookPage: pickRes.rows[0].id });
  } catch (err) {
    console.error(`[oauth:${provider}] Callback error:`, err instanceof Error ? err.message : err);
    redirectWithResult(res, {
      error: err instanceof Error ? err.message : `Failed to connect ${provider}.`
    });
  }
});

// List pending Facebook Page choices (session required)
oauthRouter.get("/facebook/pending/:id", requireAuth, async (req, res) => {
  const result = await query<{
    pages_json: Array<
      Omit<FacebookPageRecord, "accessToken"> & { accessTokenEnc: string; platform?: string }
    >;
  }>(
    `SELECT pages_json FROM pending_fb_selections
     WHERE id = $1 AND session_id_hash = $2 AND expires_at > NOW()`,
    [String(req.params.id), req.session!.idHash]
  );

  const rawList = result.rows[0]?.pages_json;
  if (result.rowCount === 0 || !Array.isArray(rawList) || rawList.some((p) => p.platform === "instagram")) {
    res.status(404).json({ error: "Facebook Page selection expired. Please reconnect." });
    return;
  }

  const pages: PendingFacebookPage[] = rawList.map((p) => ({
    id: p.id,
    name: p.name,
    category: p.category,
    pictureUrl: p.pictureUrl ?? null
  }));
  res.json({ pages });
});

const selectPageSchema = z.object({
  selectionId: z.string().uuid(),
  pageId: z.string().min(1)
});

oauthRouter.post("/facebook/select-page", requireAuth, async (req, res) => {
  const parsed = selectPageSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid Facebook Page selection payload." });
    return;
  }

  const result = await query<{
    pages_json: Array<
      Omit<FacebookPageRecord, "accessToken"> & { accessTokenEnc: string; platform?: string }
    >;
  }>(
    `SELECT pages_json FROM pending_fb_selections
     WHERE id = $1 AND session_id_hash = $2 AND expires_at > NOW()`,
    [parsed.data.selectionId, req.session!.idHash]
  );

  const rawList = result.rows[0]?.pages_json;
  if (result.rowCount === 0 || !Array.isArray(rawList) || rawList.some((p) => p.platform === "instagram")) {
    res.status(404).json({ error: "Facebook Page selection expired. Please reconnect." });
    return;
  }

  const chosen = rawList.find((p) => p.id === parsed.data.pageId);
  if (!chosen) {
    res.status(404).json({ error: "Selected Page not found." });
    return;
  }

  const { withAdvisoryLock } = await import("../db.js");
  const lockRes = await withAdvisoryLock<"ok" | "expired">(
    {
      name: `oauth-pending:${parsed.data.selectionId}`,
      key: { kind: "text", value: `pending:${parsed.data.selectionId}` },
      mode: "xact",
      tryOnly: true
    },
    async (client) => {
      const del = await client.query<{ id: string }>(
        `DELETE FROM pending_fb_selections
         WHERE id = $1 AND session_id_hash = $2 AND expires_at > NOW()
         RETURNING id`,
        [parsed.data.selectionId, req.session!.idHash]
      );
      if (del.rowCount === 0) {
        return "expired";
      }
      await upsertAccount({
        platform: "facebook",
        platformAccountId: chosen.id,
        name: chosen.name,
        username: chosen.category ?? null,
        avatarUrl: chosen.pictureUrl ?? null,
        accessToken: decryptToken(chosen.accessTokenEnc, config.tokenEncKey, `pending:facebook:${chosen.id}`),
        refreshToken: null,
        expiresAt: null,
        refreshExpiresAt: null,
        scopes: FACEBOOK_SCOPES.join(",")
      });
      return "ok";
    }
  );
  if (!lockRes.acquired) {
    res.status(409).json({ error: "Page selection is already being processed." });
    return;
  }
  if (lockRes.value === "expired") {
    res.status(409).json({ error: "This Facebook Page selection was already used or expired." });
    return;
  }
  res.json({ ok: true });
});

oauthRouter.delete("/pending/:id", requireAuth, async (req, res) => {
  await query(
    `DELETE FROM pending_fb_selections WHERE id = $1 AND session_id_hash = $2`,
    [String(req.params.id), req.session!.idHash]
  ).catch(() => undefined);
  res.json({ ok: true });
});

// List pending Instagram Unified Login account choices (session required)
oauthRouter.get("/instagram/pending/:id", requireAuth, async (req, res) => {
  const result = await query<{
    pages_json: Array<{
      platform?: string;
      id: string;
      name: string;
      username: string | null;
      avatarUrl: string | null;
      accessTokenEnc: string;
    }>;
  }>(
    `SELECT pages_json FROM pending_fb_selections
     WHERE id = $1 AND session_id_hash = $2 AND expires_at > NOW()`,
    [String(req.params.id), req.session!.idHash]
  );

  const rawList = result.rows[0]?.pages_json;
  if (result.rowCount === 0 || !Array.isArray(rawList) || !rawList.every((p) => p.platform === "instagram")) {
    res.status(404).json({ error: "Instagram account selection expired. Please reconnect." });
    return;
  }

  res.json({
    accounts: rawList.map((a) => ({
      id: a.id,
      name: a.name,
      username: a.username,
      avatarUrl: a.avatarUrl ?? null
    }))
  });
});

const selectIgAccountSchema = z.object({
  selectionId: z.string().uuid(),
  accountId: z.string().min(1)
});

oauthRouter.post("/instagram/select-account", requireAuth, async (req, res) => {
  const parsed = selectIgAccountSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid Instagram account selection payload." });
    return;
  }

  const result = await query<{
    user_expires_at: Date | null;
    pages_json: Array<{
      platform?: string;
      id: string;
      name: string;
      username: string | null;
      avatarUrl: string | null;
      accessTokenEnc: string;
    }>;
  }>(
    `SELECT user_expires_at, pages_json FROM pending_fb_selections
     WHERE id = $1 AND session_id_hash = $2 AND expires_at > NOW()`,
    [parsed.data.selectionId, req.session!.idHash]
  );

  const rawList = result.rows[0]?.pages_json;
  if (result.rowCount === 0 || !Array.isArray(rawList) || !rawList.every((p) => p.platform === "instagram")) {
    res.status(404).json({ error: "Instagram account selection expired. Please reconnect." });
    return;
  }

  const chosen = rawList.find((a) => a.id === parsed.data.accountId);
  if (!chosen) {
    res.status(404).json({ error: "Selected Instagram account not found." });
    return;
  }

  const { withAdvisoryLock } = await import("../db.js");
  const lockRes = await withAdvisoryLock<"ok" | "expired">(
    {
      name: `oauth-pending:${parsed.data.selectionId}`,
      key: { kind: "text", value: `pending:${parsed.data.selectionId}` },
      mode: "xact",
      tryOnly: true
    },
    async (client) => {
      const del = await client.query<{ id: string }>(
        `DELETE FROM pending_fb_selections
         WHERE id = $1 AND session_id_hash = $2 AND expires_at > NOW()
         RETURNING id`,
        [parsed.data.selectionId, req.session!.idHash]
      );
      if (del.rowCount === 0) {
        return "expired";
      }
      await upsertAccount(
        {
          platform: "instagram",
          platformAccountId: chosen.id,
          name: chosen.name,
          username: chosen.username,
          avatarUrl: chosen.avatarUrl ?? null,
          accessToken: decryptToken(chosen.accessTokenEnc, config.tokenEncKey, `pending:instagram:${chosen.id}`),
          refreshToken: null,
          expiresAt: result.rows[0].user_expires_at,
          refreshExpiresAt: null,
          scopes: INSTAGRAM_SCOPES.join(",")
        },
        client as unknown as { query: typeof query }
      );
      return "ok";
    }
  );
  if (!lockRes.acquired) {
    res.status(409).json({ error: "Account selection is already being processed." });
    return;
  }
  if (lockRes.value === "expired") {
    res.status(409).json({ error: "This Instagram account selection was already used or expired." });
    return;
  }
  res.json({ ok: true });
});
