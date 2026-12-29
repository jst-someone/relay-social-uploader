export interface SlotDefinition {
  id: string;
  dayOfWeek: number | null; // null = daily, 0=Sun..6=Sat
  timeOfDay: string; // HH:MM
  timezone: string;
  platforms?: string[];
  enabled: boolean;
}

function getOffsetMsAt(utcMs: number, fmt: Intl.DateTimeFormat): number {
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(utcMs)).map((p) => [p.type, p.value])
  );
  const tzYear = Number(parts.year);
  const tzMonth = Number(parts.month);
  const tzDay = Number(parts.day);
  const tzHour = Number(parts.hour === "24" ? "0" : parts.hour);
  const tzMin = Number(parts.minute);
  const tzSec = Number(parts.second);
  const asUtcMs = Date.UTC(tzYear, tzMonth - 1, tzDay, tzHour, tzMin, tzSec, 0);
  return asUtcMs - utcMs;
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * Converts a local wall-clock date/time in an IANA timezone into a UTC Date
 * using a two-pass offset lookup so DST transitions resolve accurately.
 */
export function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string
): Date {
  if (!isValidTimeZone(timeZone)) {
    throw new Error(`Invalid IANA timezone: "${timeZone}"`);
  }
  const targetUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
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
  const firstPassMs = targetUtcMs - getOffsetMsAt(targetUtcMs, fmt);
  const secondPassOffset = getOffsetMsAt(firstPassMs, fmt);
  return new Date(targetUtcMs - secondPassOffset);
}

/**
 * Finds the next available UTC timestamp matching any enabled slot that is
 * at least 5 minutes in the future and does not collide (within 10 min) with
 * an already-occupied scheduled post timestamp.
 */
export function findNextFreeSlotUtc(
  slots: SlotDefinition[],
  occupiedIsoTimes: string[],
  now: Date = new Date(),
  targetPlatforms?: string[],
  options?: { requireAllPlatforms?: boolean }
): Date | null {
  const requireAll = Boolean(options?.requireAllPlatforms);
  const active = slots.filter((s) => {
    if (!s.enabled || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.timeOfDay)) return false;
    if (!isValidTimeZone(s.timezone)) return false;
    if (
      targetPlatforms &&
      targetPlatforms.length > 0 &&
      Array.isArray(s.platforms) &&
      s.platforms.length > 0
    ) {
      return requireAll
        ? targetPlatforms.every((p) => s.platforms!.includes(p))
        : targetPlatforms.some((p) => s.platforms!.includes(p));
    }
    return true;
  });
  if (active.length === 0) return null;

  const occupiedMs = occupiedIsoTimes.map((t) => Date.parse(t)).filter((n) => !Number.isNaN(n));
  const minFutureMs = now.getTime() + 5 * 60_000;
  const candidates: Date[] = [];

  for (const slot of active) {
    const [hh, mm] = slot.timeOfDay.split(":").map(Number);
    const tz = slot.timezone;

    const dayFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      weekday: "short"
    });

    const startParts = Object.fromEntries(dayFmt.formatToParts(now).map((p) => [p.type, p.value]));
    const startYear = Number(startParts.year);
    const startMonth = Number(startParts.month);
    const startDay = Number(startParts.day);

    for (let offsetDays = 0; offsetDays < 35; offsetDays++) {
      // Pure calendar-day arithmetic avoids skipping or repeating a day across 23h/25h DST transitions
      const cal = new Date(Date.UTC(startYear, startMonth - 1, startDay + offsetDays));
      const calYear = cal.getUTCFullYear();
      const calMonth = cal.getUTCMonth() + 1;
      const calDay = cal.getUTCDate();
      const dow = cal.getUTCDay();
      if (slot.dayOfWeek !== null && slot.dayOfWeek !== dow) continue;

      const candidate = zonedDateTimeToUtc(
        calYear,
        calMonth,
        calDay,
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
