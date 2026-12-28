import { AlertTriangle, Clock } from "lucide-react";

export function formatRelativeAge(iso: string | null | undefined): {
  text: string;
  stale: boolean;
} {
  if (!iso) {
    return { text: "Scheduler has never received a cron tick", stale: true };
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    return { text: "Scheduler last run unknown", stale: true };
  }
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  const stale = diffSec > 20 * 60; // >20 min indicates cron/Render sleep risk
  if (diffSec < 60) {
    return { text: `Scheduler last ran ${diffSec}s ago`, stale: false };
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return { text: `Scheduler last ran ${diffMin}m ago`, stale };
  }
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 48) {
    return { text: `Scheduler last ran ${diffHr}h ago`, stale: true };
  }
  const diffDays = Math.floor(diffHr / 24);
  return { text: `Scheduler last ran ${diffDays}d ago`, stale: true };
}

export function SchedulerStatusNote({
  lastCronTickAt,
  compact = false
}: {
  lastCronTickAt?: string | null;
  compact?: boolean;
}) {
  const { text, stale } = formatRelativeAge(lastCronTickAt);
  return (
    <p
      className={`inline-flex items-center gap-1.5 ${
        compact ? "text-[10px]" : "text-[11px]"
      } ${stale ? "text-amber-400" : "text-ink-muted"}`}
      title={
        lastCronTickAt
          ? `Last /internal/tick: ${new Date(lastCronTickAt).toLocaleString()}`
          : "Configure an external cron job to POST /internal/tick with x-cron-secret so scheduled posts run on time even if the server sleeps."
      }
    >
      {stale ? <AlertTriangle className="h-3 w-3 shrink-0" /> : <Clock className="h-3 w-3 shrink-0" />}
      <span>
        {text}
        {stale && !compact ? " · check cron if scheduling" : ""}
      </span>
    </p>
  );
}
