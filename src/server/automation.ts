import { isLlmConfigured } from "./config.js";
import { query } from "./db.js";
import { recordLog } from "./logger.js";
import { createNotification } from "./notifications.js";
import { generateWithLlm } from "./providers/llm.js";
import { findNextFreeSlotUtc, type SlotDefinition } from "./scheduler.js";
import type { Platform } from "../shared/types.js";
import { composeCaptionWithHashtags } from "../shared/validation.js";

/**
 * Evaluates enabled automation rules against library folders.
 * Respects global pause, per-rule pause, duplicate file hashes, and UNIQUE(video_id, social_account_id).
 */
export async function runAutomationTick(): Promise<number> {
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

  let queuedCount = 0;

  for (const rule of rulesRes.rows) {
    try {
      // Load configured slots (or all enabled slots if rule didn't pick specific ones)
      const slotsRes =
        rule.slot_ids.length > 0
          ? await query<{
              id: string;
              day_of_week: number | null;
              time_of_day: string;
              timezone: string;
              enabled: boolean;
            }>(`SELECT id, day_of_week, time_of_day, timezone, enabled FROM schedule_slots WHERE id = ANY($1::uuid[]) AND enabled = TRUE`, [
              rule.slot_ids
            ])
          : await query<{
              id: string;
              day_of_week: number | null;
              time_of_day: string;
              timezone: string;
              enabled: boolean;
            }>(`SELECT id, day_of_week, time_of_day, timezone, enabled FROM schedule_slots WHERE enabled = TRUE`);

      const slots: SlotDefinition[] = slotsRes.rows.map((s) => ({
        id: s.id,
        dayOfWeek: s.day_of_week,
        timeOfDay: s.time_of_day,
        timezone: s.timezone,
        enabled: s.enabled
      }));

      // Fetch connected accounts for this rule
      const accRes = await query<{
        id: string;
        platform: Platform;
        default_ai_generated: boolean;
      }>(
        `SELECT id, platform, default_ai_generated FROM social_accounts
         WHERE id = ANY($1::uuid[]) AND status = 'connected'`,
        [rule.account_ids]
      );
      if (accRes.rows.length === 0) continue;

      // Load optional caption template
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
        }
      }

      // Find next uploaded video in the library folder not yet queued/posted to every account
      const vidRes = await query<{
        id: string;
        title: string | null;
        default_caption: string | null;
        original_filename: string;
        file_hash: string | null;
      }>(
        `SELECT v.id, v.title, v.default_caption, v.original_filename, v.file_hash
         FROM videos v
         WHERE v.folder_id = $1
           AND v.upload_status = 'uploaded'
           AND v.r2_deleted_at IS NULL
           AND EXISTS (
             SELECT 1 FROM unnest($2::uuid[]) AS acc_id
             WHERE NOT EXISTS (
               SELECT 1 FROM platform_posts pp
               WHERE pp.video_id = v.id AND pp.social_account_id = acc_id
             )
           )
         ORDER BY v.created_at ASC
         LIMIT 1`,
        [rule.folder_id, accRes.rows.map((a) => a.id)]
      );
      if (vidRes.rows.length === 0) continue;
      const video = vidRes.rows[0];

      // Duplicate detection by file hash across already-posted accounts
      const existingOccupiedRes = await query<{ scheduled_for: Date }>(
        `SELECT scheduled_for FROM platform_posts
         WHERE status IN ('scheduled', 'queued') AND scheduled_for IS NOT NULL`
      );
      const nextSlot = findNextFreeSlotUtc(
        slots,
        existingOccupiedRes.rows.map((r) => r.scheduled_for.toISOString())
      );

      let baseCaption = video.default_caption || templateBody;
      let baseTitle = (video.title || video.original_filename.replace(/\.[^.]+$/, "")).slice(0, 95);
      let tags = templateTags;

      // Only generate unreviewed AI caption if BOTH use_ai and allow_unreviewed_ai are explicitly enabled
      if (rule.use_ai && rule.allow_unreviewed_ai && isLlmConfigured()) {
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

      const finalCaption = composeCaptionWithHashtags(baseCaption, tags);
      const initialStatus = nextSlot
        ? "scheduled"
        : rule.use_ai && !rule.allow_unreviewed_ai
        ? "paused"
        : "queued";

      for (const acc of accRes.rows) {
        // Skip duplicate content hash already posted to this exact account
        if (video.file_hash) {
          const dup = await query(
            `SELECT 1 FROM platform_posts pp
             JOIN videos v ON v.id = pp.video_id
             WHERE pp.social_account_id = $1 AND v.file_hash = $2 AND v.id <> $3
             LIMIT 1`,
            [acc.id, video.file_hash, video.id]
          );
          if (dup.rowCount && dup.rowCount > 0) {
            await recordLog(
              "warn",
              "automation",
              `Skipped duplicate hash video "${baseTitle}" for ${acc.platform} account ${acc.id}.`
            );
            continue;
          }
        }

        const aiFlag = rule.default_ai_generated || acc.default_ai_generated;
        const metadata =
          acc.platform === "youtube"
            ? {
                title: baseTitle,
                description: finalCaption,
                tags: tags.map((t) => t.replace(/^#/, "")),
                categoryId: "22",
                defaultLanguage: "en",
                privacyStatus: "private",
                selfDeclaredMadeForKids: false,
                containsSyntheticMedia: aiFlag,
                hasPaidProductPlacement: false,
                license: "youtube",
                embeddable: true,
                notifySubscribers: true,
                publishAt: null
              }
            : acc.platform === "instagram"
            ? {
                caption: finalCaption,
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
                title: baseTitle,
                description: finalCaption,
                videoState: "PUBLISHED",
                scheduledPublishTime: null,
                place: null,
                isAiGenerated: aiFlag,
                paidPromotionNote: false
              }
            : {
                mode: "draft",
                caption: finalCaption,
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

        const ins = await query(
          `INSERT INTO platform_posts (
             video_id, social_account_id, platform, metadata_json, status, scheduled_for
           ) VALUES ($1, $2, $3, $4::jsonb, $5, $6)
           ON CONFLICT (video_id, social_account_id) DO NOTHING`,
          [
            video.id,
            acc.id,
            acc.platform,
            JSON.stringify(metadata),
            initialStatus,
            nextSlot ? nextSlot.toISOString() : null
          ]
        );
        if (ins.rowCount && ins.rowCount > 0) queuedCount++;
      }

      await query(`UPDATE automation_rules SET last_run_at = NOW(), updated_at = NOW() WHERE id = $1`, [
        rule.id
      ]);

      await createNotification({
        kind: "automation",
        title: `Automation "${rule.name}" queued video`,
        message: `"${baseTitle}" was ${initialStatus}${nextSlot ? ` for ${nextSlot.toISOString()}` : ""}.`,
        videoId: video.id
      });
    } catch (err) {
      await recordLog(
        "error",
        "automation",
        `Rule "${rule.name}" error: ${err instanceof Error ? err.message : err}`
      );
    }
  }

  return queuedCount;
}
