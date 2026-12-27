import {
  CheckCircle2,
  Clock,
  AlertTriangle,
  XCircle,
  Loader2,
  Inbox,
  CalendarClock,
  PauseCircle
} from "lucide-react";
import type { PostStatus } from "../../shared/types";

const CONFIG: Record<
  PostStatus,
  { label: string; className: string; icon: typeof CheckCircle2; spin?: boolean }
> = {
  queued: {
    label: "Queued",
    className: "bg-surface-muted text-ink-secondary border-border",
    icon: Clock
  },
  uploading: {
    label: "Uploading",
    className: "bg-blue-500/10 text-blue-500 border-blue-500/20",
    icon: Loader2,
    spin: true
  },
  processing: {
    label: "Processing",
    className: "bg-amber-500/10 text-amber-500 border-amber-500/20",
    icon: Loader2,
    spin: true
  },
  published: {
    label: "Published",
    className: "bg-emerald-500/10 text-emerald-500 border-emerald-500/20",
    icon: CheckCircle2
  },
  draft_sent: {
    label: "Draft sent",
    className: "bg-sky-500/10 text-sky-500 border-sky-500/20",
    icon: Inbox
  },
  scheduled: {
    label: "Scheduled",
    className: "bg-indigo-500/10 text-indigo-400 border-indigo-500/20",
    icon: CalendarClock
  },
  paused: {
    label: "Paused",
    className: "bg-neutral-500/10 text-ink-secondary border-border-strong",
    icon: PauseCircle
  },
  failed: {
    label: "Failed",
    className: "bg-rose-500/10 text-rose-500 border-rose-500/20",
    icon: XCircle
  },
  needs_check: {
    label: "Needs check",
    className: "bg-orange-500/10 text-orange-500 border-orange-500/20",
    icon: AlertTriangle
  }
};

export function StatusBadge({ status, compact = false }: { status: PostStatus; compact?: boolean }) {
  const cfg = CONFIG[status] ?? CONFIG.queued;
  const Icon = cfg.icon;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border font-medium whitespace-nowrap ${
        compact ? "px-2 py-0.5 text-[11px]" : "px-2.5 py-1 text-xs"
      } ${cfg.className}`}
    >
      <Icon className={`${compact ? "h-3 w-3" : "h-3.5 w-3.5"} ${cfg.spin ? "animate-spin" : ""}`} />
      {cfg.label}
    </span>
  );
}
