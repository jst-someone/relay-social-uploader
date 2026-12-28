import { isLlmConfigured } from "./config.js";
import { query, withAdvisoryLock } from "./db.js";
import { recordLog } from "./logger.js";
import { createNotification } from "./notifications.js";
import { generateWithLlm } from "./providers/llm.js";
import { findNextFreeSlotUtc, type SlotDefinition } from "./scheduler.js";
import type {
  FacebookMetadata,
  InstagramMetadata,
  Platform,
  TikTokMetadata,
  YouTubeMetadata
} from "../shared/types.js";
import {
  composePlatformCaption,
  ensureYouTubeShortHashtag,
  formatAccountCompactLabel,
  validateFacebookMetadata,
  validateInstagramMetadata,
  validateTikTokMetadata,
  validateYouTubeMetadata
} from "../shared/validation.js";

const AUTOMATION_ADVISORY_LOCK_ID = 742_918_555;
const INVALID_METADATA_COOLDOWN_MS = 60 * 60_000; // 1 hour
const MAX_COOLDOWN_ENTRIES = 2000;
const invalidVideoCooldown = new Map<string, number>();
const stallLogCooldown = new Map<string, number>();

function pruneCooldownMap(map: Map<string, number>, nowMs: number): void {
  for (const [k, exp] of map.entries()) {
    if (nowMs >= exp) map.delete(k);
  }
  while (map.size > MAX_COOLDOWN_ENTRIES) {
    const oldestKey = map.keys().next().value;
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

function getCooledDownVideoIdsForRule(ruleId: string, nowMs = Date.now()): string[] {
  const prefix = `${ruleId}:`;
  const ids: string[] = [];
  for (const [key, until] of invalidVideoCooldown.entries()) {
    if (nowMs >= until) {
      invalidVideoCooldown.delete(key);
      continue;
    }
    if (key.startsWith(prefix)) {
      ids.push(key.slice(prefix.length));
    }
  }
  return ids;
}

function markInvalidCooldown(ruleId: string, videoId: string, nowMs = Date.now()): void {
  pruneCooldownMap(invalidVideoCooldown, nowMs);
  invalidVideoCooldown.set(`${ruleId}:${videoId}`, nowMs + INVALID_METADATA_COOLDOWN_MS);
}

async function logStallThrottled(key: string, message: string): Promise<void> {
  const nowMs = Date.now();
  const until = stallLogCooldown.get(key) ?? 0;
  if (nowMs < until) return;
  pruneCooldownMap(stallLogCooldown, nowMs);
  stallLogCooldown.set(key, nowMs + INVALID_METADATA_COOLDOWN_MS);
  await recordLog("warn", "automation", message).catch(() => undefined);
  await createNotification({
    kind: "automation",
    title: "Automation needs attention",
    message
  }).catch(() => undefined);
}

/**
 * Evaluates enabled automation rules against library folders.
 * Uses a Postgres advisory lock so concurrent ticks never double-queue, avoids
 * head-of-line blocking on duplicate hashes or invalid metadata (cooldown),
 * validates metadata before spending LLM calls, and only notifies when rows are created.
 */
export async function runAutomationTick(): Promise<number> {
  const lockResult = await withAdvisoryLock(
    {
      name: "automation-tick",
      key: { kind: "int", id: AUTOMATION_ADVISORY_LOCK_ID },
      mode: "session",
      tryOnly: true
    },
    async () => {

    const settingsRes = await query<{ value_json: { automationGlobalPaused?: boolean } }>(
      `SELECT value_json FROM app_settings WHERE key = 'general'`
    );
    if (settingsRes.rows[0]?.value_json?.automationGlobalPaused) {
      return 0;
    }

    const rulesRes = await query<{
      id: string;
      name: string;
      folder_id: string;
      account_ids: string[];
      template_id: string | null;
      use_ai: boolean;
      allow_unreviewed_ai: boolean;
      default_ai_generated: boolean;
      slot_ids: string[];
    }>(
      `SELECT * FROM automation_rules WHERE paused = FALSE AND array_length(account_ids, 1) > 0`
    );

    let totalQueuedCount = 0;

    for (const rule of rulesRes.rows) {
      try {
        const slotsRes =
          rule.slot_ids.length > 0
            ? await query<{
                id: string;
                day_of_week: number | null;
                time_of_day: string;
                timezone: string;
                platforms: string[];
                enabled: boolean;
              }>(
                `SELECT id, day_of_week, time_of_day, timezone, platforms, enabled
                 FROM schedule_slots WHERE id = ANY($1::uuid[]) AND enabled = TRUE`,
                [rule.slot_ids]
              )
            : await query<{
                id: string;
                day_of_week: number | null;
                time_of_day: string;
                timezone: string;
                platforms: string[];
                enabled: boolean;
              }>(`SELECT id, day_of_week, time_of_day, timezone, platforms, enabled FROM schedule_slots WHERE enabled = TRUE`);

        const slots: SlotDefinition[] = slotsRes.rows.map((s) => ({
          id: s.id,
          dayOfWeek: s.day_of_week,
          timeOfDay: s.time_of_day,
          timezone: s.timezone,
          platforms: s.platforms ?? [],
          enabled: s.enabled
        }));

        const accRes = await query<{
          id: string;
          platform: Platform;
          name: string;
          username: string | null;
          expires_at: Date | null;
          default_ai_generated: boolean;
        }>(
          `SELECT id, platform, name, username, expires_at, default_ai_generated FROM social_accounts
           WHERE id = ANY($1::uuid[])
             AND status = 'connected'
             AND NOT (
               platform IN ('facebook', 'instagram')
               AND expires_at IS NOT NULL
               AND expires_at <= NOW()
             )`,
          [rule.account_ids]
        );
        if (accRes.rows.length === 0) {
          await logStallThrottled(
            `no-accounts:${rule.id}`,
            `Rule "${rule.name}" paused: none of its target accounts are connected.`
          );
          continue;
        }

        let templateBody = "";
        let templateTags: string[] = [];
        if (rule.template_id) {
          const tplRes = await query<{ body: string; hashtags: string[] }>(
            `SELECT body, hashtags FROM templates WHERE id = $1`,
            [rule.template_id]
          );
          if (tplRes.rows[0]) {
            templateBody = tplRes.rows[0].body;
            templateTags = tplRes.rows[0].hashtags ?? [];
          } else {
            await logStallThrottled(
              `missing-template:${rule.id}`,
              `Rule "${rule.name}": configured caption template is missing; falling back to video caption.`
            );
          }
        }

        // Filter out already-posted, hash-duplicate, AND cooled-down invalid videos directly in SQL
        const cooledIds = getCooledDownVideoIdsForRule(rule.id);
        const vidRes = await query<{
          id: string;
          title: string | null;
          default_caption: string | null;
          original_filename: string;
          file_hash: string | null;
          validation_json: Record<string, { compatible?: boolean; blockers?: string[] }> | null;
        }>(
          `SELECT v.id, v.title, v.default_caption, v.original_filename, v.file_hash, v.validation_json
           FROM videos v
           WHERE v.folder_id = $1
             AND v.upload_status = 'uploaded'
             AND v.r2_deleted_at IS NULL
             AND ($3::uuid[] = '{}' OR NOT (v.id = ANY($3::uuid[])))
             AND EXISTS (
               SELECT 1 FROM unnest($2::uuid[]) AS acc_id
               WHERE NOT EXISTS (
                 SELECT 1 FROM platform_posts pp
                 WHERE pp.video_id = v.id AND pp.social_account_id = acc_id
               )
               AND (
                 v.file_hash IS NULL
                 OR NOT EXISTS (
                   SELECT 1 FROM platform_posts pp2
                   JOIN videos v2 ON v2.id = pp2.video_id
                   WHERE pp2.social_account_id = acc_id
                     AND v2.file_hash = v.file_hash
                     AND v2.id <> v.id
                 )
               )
             )
           ORDER BY v.created_at ASC
           LIMIT 100`,
          [rule.folder_id, accRes.rows.map((a) => a.id), cooledIds]
        );
        if (vidRes.rows.length === 0) continue;
        if (vidRes.rows.length === 100) {
          await logStallThrottled(
            `candidate-cap:${rule.id}`,
            `Rule "${rule.name}": more than 100 unposted videos matched in folder; scanning the oldest 100 first.`
          );
        }

        // Check AI-review pause FIRST so paused drafts never reserve/waste live schedule slots
        const requiresReviewPause = rule.use_ai && !rule.allow_unreviewed_ai;

        let nextSlot: Date | null = null;
        const perPlatformSlot = new Map<Platform, Date | null>();
        if (!requiresReviewPause) {
          // Never silently queue immediately when no enabled slots exist — pause & notify explicitly (C14)
          if (slots.length === 0) {
            await logStallThrottled(
              `slot-disabled:${rule.id}`,
              rule.slot_ids.length > 0
                ? `Rule "${rule.name}" paused: all selected schedule slots are disabled or missing.`
                : `Rule "${rule.name}" paused: no enabled schedule slots exist. Add or enable a slot in Calendar & Slots.`
            );
            continue;
          }
          const existingOccupiedRes = await query<{ scheduled_for: Date }>(
            `SELECT scheduled_for FROM platform_posts
             WHERE status IN ('scheduled', 'queued') AND scheduled_for IS NOT NULL`
          );
          const occupiedIsos = existingOccupiedRes.rows.map((r) => r.scheduled_for.toISOString());
          const rulePlatforms = Array.from(new Set(accRes.rows.map((a) => a.platform)));
          nextSlot = findNextFreeSlotUtc(slots, occupiedIsos, new Date(), rulePlatforms, {
            requireAllPlatforms: true
          });
          if (slots.length > 0 && !nextSlot) {
            // Fall back to per-platform slots when no single slot covers all rule platforms
            let anyPlatformMatched = false;
            for (const p of rulePlatforms) {
              const pSlot = findNextFreeSlotUtc(slots, occupiedIsos, new Date(), [p]);
              perPlatformSlot.set(p, pSlot);
              if (pSlot) anyPlatformMatched = true;
            }
            if (!anyPlatformMatched) {
              await logStallThrottled(
                `no-slot:${rule.id}`,
                `Rule "${rule.name}" stalled: no enabled slot with a valid timezone matches platforms (${rulePlatforms.join(", ")}).`
              );
              continue;
            }
          }
        }

        const initialStatus = requiresReviewPause
          ? "paused"
          : nextSlot || perPlatformSlot.size > 0
          ? "scheduled"
          : "queued";

        let llmCallsForRule = 0;

        for (const video of vidRes.rows) {
          // Determine which target accounts actually need this video (skip existing rows, hash dups, & incompatible media)
          const pendingAccounts: typeof accRes.rows = [];
          for (const acc of accRes.rows) {
            const pVal = video.validation_json?.[acc.platform];
            if (pVal && pVal.compatible === false) {
              continue;
            }
            const existingPost = await query(
              `SELECT 1 FROM platform_posts WHERE video_id = $1 AND social_account_id = $2 LIMIT 1`,
              [video.id, acc.id]
            );
            if (existingPost.rowCount && existingPost.rowCount > 0) continue;

            if (video.file_hash) {
              const dup = await query(
                `SELECT 1 FROM platform_posts pp
                 JOIN videos v ON v.id = pp.video_id
                 WHERE pp.social_account_id = $1 AND v.file_hash = $2 AND v.id <> $3
                 LIMIT 1`,
                [acc.id, video.file_hash, video.id]
              );
              if (dup.rowCount && dup.rowCount > 0) {
                continue;
              }
            }
            pendingAccounts.push(acc);
          }

          // All target accounts already have this video, duplicate hash, or incompatible media
          if (pendingAccounts.length === 0) {
            markInvalidCooldown(rule.id, video.id);
            continue;
          }

          let baseCaption = video.default_caption?.trim() || templateBody;
          const baseTitle = (video.title || video.original_filename.replace(/\.[^.]+$/, "")).slice(0, 95);
          let tags = templateTags;

          const buildMetadata = (acc: (typeof accRes.rows)[number], captionText: string, tagList: string[]) => {
            const aiFlag = rule.default_ai_generated || acc.default_ai_generated;
            return acc.platform === "youtube"
              ? {
                  title: baseTitle.replace(/[<>]/g, ""),
                  description: ensureYouTubeShortHashtag(captionText),
                  tags: tagList.map((t) => t.replace(/^#/, "")),
                  categoryId: "22",
                  defaultLanguage: "en",
                  privacyStatus: "public",
                  selfDeclaredMadeForKids: false,
                  containsSyntheticMedia: aiFlag,
                  hasPaidProductPlacement: false,
                  license: "youtube",
                  embeddable: true,
                  notifySubscribers: true,
                  publishAt: null,
                  uploadMode: "short"
                }
              : acc.platform === "instagram"
              ? {
                  caption: captionText.slice(0, 2200),
                  shareToFeed: true,
                  thumbOffsetMs: 1000,
                  coverUrl: null,
                  collaborators: [],
                  userTags: [],
                  locationId: null,
                  audioName: null,
                  isAiGenerated: aiFlag,
                  paidPromotionNote: false
                }
              : acc.platform === "facebook"
              ? {
                  title: baseTitle.slice(0, 120),
                  description: captionText,
                  videoState: "PUBLISHED",
                  scheduledPublishTime: null,
                  place: null,
                  isAiGenerated: aiFlag,
                  paidPromotionNote: false
                }
              : {
                  mode: "draft",
                  caption: captionText.slice(0, 2200),
                  privacyLevel: "",
                  allowComment: false,
                  allowDuet: false,
                  allowStitch: false,
                  isAigc: aiFlag,
                  brandContentToggle: false,
                  brandOrganicToggle: false,
                  musicUsageConsent: false,
                  videoCoverTimestampMs: 1000
                };
          };

          const validateMeta = (platform: Platform, metadata: Record<string, unknown>) =>
            platform === "youtube"
              ? validateYouTubeMetadata(metadata as unknown as YouTubeMetadata)
              : platform === "instagram"
              ? validateInstagramMetadata(metadata as unknown as InstagramMetadata)
              : platform === "facebook"
              ? validateFacebookMetadata(metadata as unknown as FacebookMetadata)
              : validateTikTokMetadata(metadata as unknown as TikTokMetadata, false);

          // Check slot availability BEFORE spending an LLM call or applying 1h invalid cooldown
          const unmatchedPlatforms = new Set<Platform>();
          const slotEligibleAccounts: typeof accRes.rows = [];
          for (const acc of pendingAccounts) {
            const slotForAcc = requiresReviewPause
              ? null
              : nextSlot ?? perPlatformSlot.get(acc.platform) ?? null;
            if (!requiresReviewPause && slots.length > 0 && !slotForAcc) {
              unmatchedPlatforms.add(acc.platform);
              await logStallThrottled(
                `no-slot:${rule.id}:${acc.platform}`,
                `Rule "${rule.name}": skipping ${acc.platform} until an enabled slot with a valid timezone matches it.`
              );
              continue;
            }
            if (
              slotForAcc &&
              (acc.platform === "facebook" || acc.platform === "instagram") &&
              acc.expires_at &&
              acc.expires_at.getTime() <= slotForAcc.getTime()
            ) {
              const label = formatAccountCompactLabel(acc);
              await logStallThrottled(
                `expiring-slot:${rule.id}:${acc.id}`,
                `Rule "${rule.name}": skipping ${label} because its token expires before slot ${slotForAcc.toISOString()}.`
              );
              continue;
            }
            slotEligibleAccounts.push(acc);
          }

          if (slotEligibleAccounts.length === 0) {
            // Waiting for slots is NOT invalid metadata — never put on 1h invalid cooldown
            continue;
          }

          // Pre-validate base template/video metadata BEFORE spending an LLM call
          // (skip pre-cooldown if AI is enabled so AI gets a chance to fix missing caption/text)
          const canTryAi = rule.use_ai && rule.allow_unreviewed_ai && isLlmConfigured() && llmCallsForRule < 1;
          const preValidAccounts = slotEligibleAccounts.filter((acc) => {
            const preCaption = composePlatformCaption(baseCaption, tags, acc.platform).caption;
            return validateMeta(acc.platform, buildMetadata(acc, preCaption, tags)).valid;
          });
          if (preValidAccounts.length === 0 && !canTryAi) {
            if (unmatchedPlatforms.size === 0) {
              markInvalidCooldown(rule.id, video.id);
              await recordLog(
                "warn",
                "automation",
                `Skipped "${baseTitle}" for rule "${rule.name}" (cooldown 1h): base metadata invalid for all target accounts.`
              );
            } else {
              await logStallThrottled(
                `mixed-invalid-unmatched:${rule.id}:${video.id}`,
                `Rule "${rule.name}": "${baseTitle}" invalid on slot-matched accounts while waiting for slots on ${Array.from(unmatchedPlatforms).join(", ")}.`
              );
            }
            continue;
          }

          if (canTryAi) {
            llmCallsForRule++;
            try {
              const gen = await generateWithLlm({
                task: "caption",
                platform: "all",
                topic: baseTitle,
                notes: templateBody || undefined
              });
              baseCaption = gen.text;
              tags = Array.from(new Set([...tags, ...gen.hashtags]));
            } catch (err) {
              await recordLog(
                "warn",
                "automation",
                `AI draft failed for rule "${rule.name}", falling back to template: ${err instanceof Error ? err.message : err}`
              );
            }
          }

          let ruleCreated = 0;
          const createdSummaries: string[] = [];
          const createdStatuses = new Set<string>();
          let metadataInvalidCount = 0;

          for (const acc of slotEligibleAccounts) {
            const slotForAcc = requiresReviewPause
              ? null
              : nextSlot ?? perPlatformSlot.get(acc.platform) ?? null;

            const statusForAcc = requiresReviewPause
              ? "paused"
              : slotForAcc
              ? "scheduled"
              : "queued";
            const captionResult = composePlatformCaption(baseCaption, tags, acc.platform);
            const metadata = buildMetadata(acc, captionResult.caption, tags);
            const accLabel = formatAccountCompactLabel(acc);

            // Validate final metadata before inserting so invalid automation posts fail loudly into logs
            const check = validateMeta(acc.platform, metadata);
            if (!check.valid) {
              metadataInvalidCount++;
              await recordLog(
                "warn",
                "automation",
                `Skipped invalid ${acc.platform} (${accLabel}) metadata for rule "${rule.name}": ${check.errors.join("; ")}`
              );
              continue;
            }

            // Full UNIQUE (video_id, social_account_id) was replaced by an active-only partial
            // unique index in migration 006 so manual "Post again" works. Automation still
            // skips any video+account pair that already has ANY post row.
            const ins = await query(
              `INSERT INTO platform_posts (
                 video_id, social_account_id, platform, metadata_json, status, scheduled_for
               )
               SELECT $1, $2, $3, $4::jsonb, $5, $6
               WHERE NOT EXISTS (
                 SELECT 1 FROM platform_posts
                 WHERE video_id = $1 AND social_account_id = $2
               )
               ON CONFLICT DO NOTHING`,
              [
                video.id,
                acc.id,
                acc.platform,
                JSON.stringify(metadata),
                statusForAcc,
                slotForAcc ? slotForAcc.toISOString() : null
              ]
            );
            if (ins.rowCount && ins.rowCount > 0) {
              ruleCreated++;
              totalQueuedCount++;
              createdStatuses.add(statusForAcc);
              const trimSuffix =
                captionResult.droppedHashtags > 0
                  ? ` (${captionResult.usedHashtags}/${captionResult.totalHashtags} tags)`
                  : "";
              createdSummaries.push(
                slotForAcc
                  ? `${acc.platform} ${accLabel} scheduled ${slotForAcc.toISOString()}${trimSuffix}`
                  : `${acc.platform} ${accLabel} ${statusForAcc}${trimSuffix}`
              );
            }
          }

          if (ruleCreated > 0) {
            await query(`UPDATE automation_rules SET last_run_at = NOW(), updated_at = NOW() WHERE id = $1`, [
              rule.id
            ]);
            const actionLabel =
              createdStatuses.size === 1
                ? Array.from(createdStatuses)[0]
                : "processed";
            const skipNote =
              unmatchedPlatforms.size > 0
                ? `; waiting for slot on ${Array.from(unmatchedPlatforms).join(", ")}`
                : "";
            await createNotification({
              kind: "automation",
              title: `Automation "${rule.name}" ${actionLabel} video`,
              message: `"${baseTitle}": ${createdSummaries.join(", ")} (${ruleCreated} account${ruleCreated === 1 ? "" : "s"}${skipNote}).`,
              videoId: video.id
            });
            break; // One new video per rule per tick
          } else if (metadataInvalidCount > 0 && unmatchedPlatforms.size === 0) {
            markInvalidCooldown(rule.id, video.id);
          }
        }
      } catch (err) {
        await recordLog(
          "error",
          "automation",
          `Rule "${rule.name}" error: ${err instanceof Error ? err.message : err}`
        );
      }
    }

    return totalQueuedCount;
    }
  );
  return lockResult.acquired ? lockResult.value : 0;
}
