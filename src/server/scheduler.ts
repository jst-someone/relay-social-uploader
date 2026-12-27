export interface SlotDefinition {
  id: string;
  dayOfWeek: number | null; // null = daily, 0=Sun..6=Sat
  timeOfDay: string; // HH:MM
  timezone: string;
  enabled: boolean;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6
};

/**
 * Converts a local wall-clock date/time in an IANA timezone into a UTC Date.
 */
export function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  const approxUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(approxUtcMs)).map((p) => [p.type, p.value])
  );
  const tzYear = Number(parts.year);
  const tzMonth = Number(parts.month);
  const tzDay = Number(parts.day);
  const tzHour = Number(parts.hour === "24" ? "0" : parts.hour);
  const tzMin = Number(parts.minute);
  const asUtcMs = Date.UTC(tzYear, tzMonth - 1, tzDay, tzHour, tzMin, 0, 0);
  const offsetMs = asUtcMs - approxUtcMs;
  return new Date(approxUtcMs - offsetMs);
}

/**
 * Finds the next available UTC timestamp matching any enabled slot that is
 * at least 5 minutes in the future and does not collide (within 10 min) with
 * an already-occupied scheduled post timestamp.
 */
export function findNextFreeSlotUtc(
  slots: SlotDefinition[],
  occupiedIsoTimes: string[],
  now: Date = new Date()
): Date | null {
  const active = slots.filter((s) => s.enabled && /^\d{2}:\d{2}$/.test(s.timeOfDay));
  if (active.length === 0) return null;

  const occupiedMs = occupiedIsoTimes.map((t) => Date.parse(t)).filter((n) => !Number.isNaN(n));
  const minFutureMs = now.getTime() + 5 * 60_000;
  const candidates: Date[] = [];

  for (const slot of active) {
    const [hh, mm] = slot.timeOfDay.split(":").map(Number);
    const tz = slot.timezone || "UTC";

    const dayFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short"
    });

    for (let offsetDays = 0; offsetDays < 35; offsetDays++) {
      const refDate = new Date(now.getTime() + offsetDays * 86_400_000);
      const parts = Object.fromEntries(dayFmt.formatToParts(refDate).map((p) => [p.type, p.value]));
      const dow = WEEKDAY_MAP[parts.weekday] ?? 0;
      if (slot.dayOfWeek !== null && slot.dayOfWeek !== dow) continue;

      const candidate = zonedDateTimeToUtc(
        Number(parts.year),
        Number(parts.month),
        Number(parts.day),
        hh,
        mm,
        tz
      );
      if (candidate.getTime() < minFutureMs) continue;

      const collides = occupiedMs.some((ms) => Math.abs(ms - candidate.getTime()) < 10 * 60_000);
      if (!collides) {
        candidates.push(candidate);
        break;
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.getTime() - b.getTime());
  return candidates[0];
}
