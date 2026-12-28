# Relay Studio — Personal Multi-Platform Video Uploader

A single-owner personal web studio to upload a video **once** (direct multipart to private Backblaze B2), inspect it with FFprobe, review the exact final text and compliance flags per platform, and publish to **YouTube**, **Instagram Reels**, **Facebook Page Reels**, and **TikTok (Draft Mode)**.

---

## Architecture

```text
Browser ──► POST /api/uploads (presigned multipart URLs) ──► Backblaze B2 (private, S3-compatible)
Browser ──► POST /api/videos/:id/publish ──► Postgres (platform_posts)
In-process single-concurrency runner (FOR UPDATE SKIP LOCKED) ──► YouTube | Instagram | Facebook | TikTok
Browser polls GET /api/videos/:id every 5 s (keeps Render free awake)
```

- **Backend & Frontend in one service:** Node.js + TypeScript, Express, React + Vite + Tailwind CSS.
- **Database:** PostgreSQL on Supabase or Neon (*do not use Render free Postgres — it expires after 30 days*).
- **Storage:** Private Backblaze B2 bucket via its S3-compatible API (10 GB free tier). Files auto-delete `B2_CLEANUP_DAYS` (default `7`) days after **all** platform posts succeed when auto-cleanup is enabled. Files with `failed`, `needs_check`, `scheduled`, or `Keep` status are never deleted.
- **Security:** Single owner (`ADMIN_EMAIL` + `ADMIN_PASSWORD_HASH` via Argon2id), HTTP-only Postgres-backed session cookie, rate-limited login, AES-256-GCM encrypted OAuth tokens (`TOKEN_ENC_KEY`), CSRF-verified `state` (+ PKCE for TikTok).

---

## Quick Start (Local Development)

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Copy env file and generate secrets:**
   ```bash
   cp .env.example .env
   openssl rand -hex 32   # use for SESSION_SECRET
   openssl rand -hex 32   # use for TOKEN_ENC_KEY
   openssl rand -hex 24   # use for CRON_SECRET
   npm run hash-password -- "your-strong-password"
   ```

3. **Run database migrations:**
   ```bash
   npm run migrate
   ```

4. **Start dev server (API :3000 + Vite :5173):**
   ```bash
   npm run dev
   ```

5. **Run automated tests & build:**
   ```bash
   npm test
   npm run typecheck
   npm run build
   npm start
   ```

> **UI-only preview (no DB/B2/OAuth needed):** Run `npm run preview:demo` to click through the full studio UI with mocked data at `http://localhost:4173`.

---

## One-Time Cloud & Developer Console Setup

Set `APP_URL` to your deployed Render URL (e.g. `https://relay-studio.onrender.com`). All OAuth redirect URIs follow:

```text
{APP_URL}/api/oauth/google/callback
{APP_URL}/api/oauth/facebook/callback
{APP_URL}/api/oauth/instagram/callback
{APP_URL}/api/oauth/tiktok/callback
```

### 1. Backblaze B2 (Private Bucket + S3 Key + Lifecycle + CORS)
1. Create a **Private** bucket in Backblaze B2 (e.g. `social-uploader-media`).
2. Copy the bucket's **Endpoint** from the bucket card (format: `s3.<region>.backblazeb2.com`, e.g. `s3.us-west-004.backblazeb2.com`). Set:
   - `B2_ENDPOINT=https://s3.us-west-004.backblazeb2.com`
   - `B2_REGION=us-west-004` *(must match the bucket region — do not use `auto`)*
   - `B2_BUCKET=social-uploader-media`
3. Under **Application Keys → Add a New Application Key**, create a **non-master** key scoped to that bucket with **Read and Write** access *(the master key does not work with the S3-compatible API)*. Set:
   - `B2_KEY_ID` = `keyID`
   - `B2_APP_KEY` = `applicationKey`
4. Open **Bucket Settings → Lifecycle Settings** and choose **Keep only the last version of the file** (so deleted videos do not stay hidden and consume your 10 GB free tier).
5. Configure **CORS Rules** on the bucket (via the B2 web UI under **Bucket Settings → CORS Rules**, or the `b2` CLI) so direct browser multipart uploads work and expose `ETag`:
   ```json
   [
     {
       "corsRuleName": "relay-studio-s3-uploads",
       "allowedOrigins": [
         "https://your-app.onrender.com",
         "http://localhost:5173"
       ],
       "allowedHeaders": ["*"],
       "allowedOperations": ["s3_put", "s3_get", "s3_head"],
       "exposeHeaders": ["etag"],
       "maxAgeSeconds": 3600
     }
   ]
   ```
   *(If you configure CORS in the B2 web UI toggle mode instead of JSON, allow both **S3** and your app origin, and ensure `ETag` is exposed.)*

### 2. YouTube (Google Cloud Console)
1. Create a Google Cloud project and enable **YouTube Data API v3**.
2. Configure **OAuth consent screen**: choose **External**, add your Gmail as a Test User while testing, and switch publishing status to **In production** before daily use (*Testing mode refresh tokens expire after 7 days*).
3. Create **OAuth 2.0 Client ID** (Web application) with redirect URI:
   `{APP_URL}/api/oauth/google/callback`
4. Scopes requested: `youtube.upload`, `youtube.readonly`.
5. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`.
6. *Quota note (verified Dec 2026):* Since June 1, 2026, `videos.insert` has its own dedicated bucket of **100 uploads/day** (separate from the 10,000 units/day general bucket). After uploading, Relay Studio reads back `videos.list` and shows the **actual privacy status** returned (unverified projects may force `private`).

### 3. Facebook Page (Meta for Developers)
1. Create a Meta App (Business type) and add **Facebook Login**.
2. Add Valid OAuth Redirect URI:
   `{APP_URL}/api/oauth/facebook/callback`
3. Add your Facebook account as Administrator/Developer role holder in App Roles.
4. In **Use cases → Manage everything on your Page → Customize → Permissions and features**, add `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, and **`business_management`** *(required so Pages managed via a Business Portfolio / New Pages Experience are discoverable; without it Facebook login fails with Invalid Scopes)*.
5. Set `META_APP_ID`, `META_APP_SECRET`, and optionally `META_GRAPH_VERSION` (default `v26.0`).
6. Ensure your Facebook user has **Full Control** (or `MANAGE` / `CREATE_CONTENT` task) on the Page inside your Business Portfolio.
7. If your account manages multiple Pages, the Connections page opens a Page picker modal after OAuth; a single Page auto-connects.
8. *Limit:* 30 API Reels per 24 hours per Page; Reels must be 3–90 seconds.

### 4. Instagram (Instagram API with Unified Login)
Meta no longer offers the standalone "API setup with Instagram login" for newer apps; Relay Studio uses **Instagram API with Unified Login** (built on **Facebook Login for Business** with `config_id`).
1. Ensure your Meta App is **Business** type and owned by a **Meta Business Portfolio**, with your **Instagram professional account** (Creator or Business) added to that same portfolio and assigned to your user.
2. In your Meta App Dashboard, go to **Use cases → Manage messaging & content on Instagram → Customize → API setup with Unified login → 1. Configure your app**.
3. Create/select a configuration with the **Instagram Login Compatible** label, **System-user access token (SUAT)**, **Expiration: Never**, **Business assets: Instagram account (required)**, and permissions trimmed to `instagram_basic` and `instagram_content_publish` (add `instagram_manage_insights` only if you enable analytics).
4. Save the Redirect URL inside that configuration:
   `{APP_URL}/api/oauth/instagram/callback`
5. While the app is in Development mode, add your Instagram professional account as an **Instagram Tester** and accept the invite inside the Instagram app.
6. Set `INSTAGRAM_CONFIG_ID` (non-secret Configuration ID) alongside `META_APP_ID`, `META_APP_SECRET`, and optionally `META_GRAPH_VERSION` (default `v26.0`). Separate `INSTAGRAM_APP_ID` / `INSTAGRAM_APP_SECRET` are **not** used.
7. *Note:* System-user tokens configured with **Expiration: Never** do not expire and are never passed to `ig_refresh_token`. Relay Studio only marks the account `needs_reconnect` on revocation or auth errors (e.g. HTTP 401 / Meta code 190). If multiple Instagram accounts are shared, the Connections page opens an account picker modal after OAuth.

### 5. TikTok (TikTok for Developers)
1. Create an app in the TikTok Developer Portal and add **Login Kit** + **Content Posting API**.
2. Add Redirect URI:
   `{APP_URL}/api/oauth/tiktok/callback`
3. Add your TikTok account under Sandbox / Target Users.
4. Request scopes `user.info.basic` and `video.upload` (default Draft Mode).
5. Set `TIKTOK_CLIENT_KEY` and `TIKTOK_CLIENT_SECRET`.
6. **Important:** Personal tools are not accepted for TikTok's Direct Post audit. Leave `ENABLE_TIKTOK_DIRECT_POST=false` so videos upload as **Inbox Drafts** (max 5 pending drafts/24h). After sending, Relay Studio shows a **Copy caption** button, video download fallback, and finish checklist.

---

## Deploying to Render (Free Web Service)

1. Push this repo to GitHub.
2. Create a **New Web Service** on Render:
   - **Build Command:** `npm ci --include=dev && npm run build` *(required when `NODE_ENV=production` is set so `vite` and `typescript` install)*
   - **Start Command:** `npm start`
   - **Health Check Path:** `/healthz`
3. Add all variables from `.env.example`.
4. Migrations run automatically on startup.
5. *(Optional for scheduled Instagram posts & B2 cleanup)* Point a free cron service (e.g. cron-job.org or GitHub Actions) at:
   `POST {APP_URL}/internal/tick` with header `x-cron-secret: {CRON_SECRET}`.

---

## Verified API Details (as of Dec 2026)

| Spec Item | Current Verified Status |
|---|---|
| YouTube `status.containsSyntheticMedia` | Supported on `videos.insert` and readable via `videos.list`. |
| YouTube `paidProductPlacementDetails` | Supported via `part=snippet,status,paidProductPlacementDetails`. |
| YouTube `videos.insert` quota | Dedicated **100 uploads/day** bucket since June 1, 2026. |
| Instagram `is_ai_generated` | Supported on `graph.facebook.com/{version}/{ig-id}/media` (Unified Login SUAT). |
| Instagram hashtag limit | App enforces **5 hashtags** since Dec 2025; API still mentions 30. UI warns above 5. |
| Instagram paid promotion | Not exposed on Content Publishing API; UI displays a reminder when toggled on. |
| Facebook `video_reels` `is_ai_generated` | Supported on `upload_phase=finish` for Page Reels. |
| Facebook `video_reels` cover/thumbnail | Custom thumbnail uploaded post-upload via `POST /{video_id}/thumbnails`. |
| Facebook paid promotion | Not exposed on `video_reels`; UI displays a reminder when toggled on. |
| TikTok `video.upload` Draft Mode | Max 5 pending drafts per 24h; no caption/privacy/AI flags accepted on API call. |
| **Still test with real account** | Confirm unverified GCP project privacy lock behavior & TikTok portal access to `video.upload` on your sandbox account. |

---

## Milestone Acceptance Checklist

1. **Foundation:** Login, Postgres migrations (`001_initial.sql`, `002_v2_features.sql`), 200 MB Backblaze B2 multipart upload, FFprobe validation, Compose form.
2. **YouTube:** Title, description, tags, AI flag, and privacy match in YouTube Studio; resumable upload continues after server restart.
3. **Instagram & Facebook:** Publish one Reel each; AI label visible; retrying `needs_check` does not duplicate posts.
4. **TikTok Draft:** Draft appears in TikTok mobile inbox; Copy caption + checklist works.
5. **History, Scheduling, Calendar, Notifications:** Unified UTC scheduler (`scheduled_for`), Day/Week/Month calendar, recurring slots, external cron (`POST /internal/tick` every 10 min), in-app & browser notifications.
6. **AI Assistant & Templates:** Set `LLM_API_KEY` + `LLM_MODEL` (optional `LLM_BASE_URL`) for caption/title/hashtag/hook/idea/rewrite drafts and saved templates.
7. **Media Library, Bulk Upload & Automation:** Library folders, duplicate hash check, `Keep` protection, optional auto-cleanup, folder automation rules with global/per-rule pause, multiple accounts per platform.
8. **Analytics:** Daily snapshots (`analytics_snapshots`), weekly/monthly dashboard, platform comparison, best performers; missing metrics display as `Not available`.
9. **Themes, Mobile Polish, Backup & Logs:** Dark/light themes, token-free JSON backup/restore, downloadable sanitized logs (tokens redacted).
