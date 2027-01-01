import { Router } from "express";
import { requireAuth } from "../auth.js";
import { query } from "../db.js";
import type { NotificationDTO } from "../../shared/types.js";

export const notificationsRouter = Router();
notificationsRouter.use(requireAuth);

notificationsRouter.get("/", async (_req, res) => {
  const [result, countRes] = await Promise.all([
    query<{
      id: string;
      kind: NotificationDTO["kind"];
      title: string;
      message: string;
      video_id: string | null;
      read_at: Date | null;
      created_at: Date;
    }>(`SELECT * FROM notifications ORDER BY created_at DESC LIMIT 50`),
    query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM notifications WHERE read_at IS NULL`)
  ]);

  const notifications: NotificationDTO[] = result.rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    message: r.message,
    videoId: r.video_id,
    readAt: r.read_at ? r.read_at.toISOString() : null,
    createdAt: r.created_at.toISOString()
  }));

  res.json({
    notifications,
    unreadCount: Number(countRes.rows[0]?.cnt ?? 0)
  });
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

notificationsRouter.post("/:id/read", async (req, res) => {
  const id = String(req.params.id);
  if (!UUID_RE.test(id)) {
    res.status(400).json({ error: "Invalid notification ID." });
    return;
  }
  await query(`UPDATE notifications SET read_at = NOW() WHERE id = $1`, [id]);
  res.json({ ok: true });
});

notificationsRouter.post("/read-all", async (_req, res) => {
  await query(`UPDATE notifications SET read_at = NOW() WHERE read_at IS NULL`);
  res.json({ ok: true });
});
