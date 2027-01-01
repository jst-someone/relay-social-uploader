import { query } from "./db.js";
import { forwardNotificationEmail } from "./email.js";
import type { NotificationDTO } from "../shared/types.js";

export async function createNotification(input: {
  kind: NotificationDTO["kind"];
  title: string;
  message: string;
  videoId?: string | null;
}): Promise<void> {
  try {
    await query(
      `INSERT INTO notifications (kind, title, message, video_id)
       VALUES ($1, $2, $3, $4)`,
      [input.kind, input.title.slice(0, 160), input.message.slice(0, 600), input.videoId ?? null]
    );
  } catch {
    // Non-fatal
    return;
  }

  // Fire-and-forget email forwarding: never blocks, delays, or fails callers
  void forwardNotificationEmail(input).catch(() => undefined);
}
