/**
 * Converts a UTC ISO timestamp into a "YYYY-MM-DDTHH:mm" string in the given IANA timezone
 * for use in HTML <input type="datetime-local"> controls.
 */
export function formatUtcToDatetimeLocalInTz(iso: string, timeZone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  let safeTz = timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: safeTz }).format(date);
  } catch {
    safeTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: safeTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  const hr = get("hour") === "24" ? "00" : get("hour");
  return `${get("year")}-${get("month")}-${get("day")}T${hr}:${get("minute")}`;
}

/**
 * Parses a "YYYY-MM-DDTHH:mm" datetime-local value as wall time in the given IANA timezone
 * and returns its UTC epoch milliseconds (or NaN if invalid).
 */
export function parseDatetimeLocalInTzToUtcMs(localVal: string, timeZone: string): number {
  const m = localVal.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return NaN;
  const [, yStr, moStr, dStr, hStr, miStr] = m;
  const y = Number(yStr);
  const mo = Number(moStr);
  const d = Number(dStr);
  const h = Number(hStr);
  const mi = Number(miStr);

  let safeTz = timeZone;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: safeTz }).format(new Date());
  } catch {
    return Date.parse(localVal);
  }

  // Two-pass wall-time -> UTC offset resolution for DST safety
  const naiveUtc = Date.UTC(y, mo - 1, d, h, mi, 0, 0);
  const offsetAt = (ms: number): number => {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: safeTz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    }).formatToParts(new Date(ms));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const hr = get("hour") === 24 ? 0 : get("hour");
    const wallAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), hr, get("minute"), get("second"));
    return wallAsUtc - ms;
  };
  const guess1 = naiveUtc - offsetAt(naiveUtc);
  return naiveUtc - offsetAt(guess1);
}
