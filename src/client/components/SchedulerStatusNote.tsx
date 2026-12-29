import { useEffect, useState } from "react";
import { AlertTriangle, Clock } from "lucide-react";

export function formatRelativeAge(iso: string | null | undefined, nowMs = Date.now()): {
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
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000));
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
  lastAttemptAt,
  lastTickOk,
  lastErrors,
  compact = false
}: {
  lastCronTickAt?: string | null;
  lastAttemptAt?: string | null;
  lastTickOk?: boolean | null;
  lastErrors?: string[];
  compact?: boolean;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  const attemptMs = lastAttemptAt ? Date.parse(lastAttemptAt) : NaN;
  const okMs = lastCronTickAt ? Date.parse(lastCronTickAt) : NaN;
  const attemptIsNewer =
    Number.isFinite(attemptMs) && (!Number.isFinite(okMs) || attemptMs > okMs);

  const attemptAge = lastAttemptAt ? formatRelativeAge(lastAttemptAt, nowMs) : null;
  const { text: okText, stale: okStale } = formatRelativeAge(lastCronTickAt, nowMs);

  let label = okText;
  let absIso = lastCronTickAt;
  let stale = okStale;
  let showCronHint = okStale;
  let errorDetail: string | null = null;

  if (attemptIsNewer && attemptAge && !attemptAge.stale) {
    absIso = lastAttemptAt;
    if (lastTickOk === false) {
      label = attemptAge.text.replace("Scheduler last ran", "Cron ran") + " (last tick had an error)";
      stale = true;
      showCronHint = false;
      errorDetail = lastErrors && lastErrors.length > 0 ? lastErrors[0] : null;
    } else {
      label = attemptAge.text.replace("Scheduler last ran", "Scheduler active");
      stale = false;
      showCronHint = false;
    }
  }

  const absText = absIso ? new Date(absIso).toLocaleString() : null;
  return (
    <div
      className={`inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 ${
        compact ? "text-[10px]" : "text-[11px]"
      } ${stale ? "text-amber-400" : "text-ink-muted"}`}
    >
      {stale ? <AlertTriangle className="h-3 w-3 shrink-0" /> : <Clock className="h-3 w-3 shrink-0" />}
      <span>{label}</span>
      {absText && !compact && <span className="opacity-75">({absText})</span>}
      {errorDetail && !compact && <span className="opacity-90">· {errorDetail}</span>}
      {showCronHint && (
        <span className="opacity-90">
          · POST <code className="font-mono">/internal/tick</code> with <code className="font-mono">x-cron-secret</code> every 10m
        </span>
      )}
    </div>
  );
}
