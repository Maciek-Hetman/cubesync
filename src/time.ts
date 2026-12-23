// Timestamps are stored as fixed-width UTC text with microsecond precision
// (YYYY-MM-DDTHH:MM:SS.ffffffZ) so lexical order equals chronological order.

export const ZERO_TIME = "0001-01-01T00:00:00.000000Z";

const RFC3339 =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(?:Z|([+-])(\d{2}):(\d{2}))$/;

/** Parses strict RFC 3339 into the stored form, or returns null. Sub-microsecond digits are truncated. */
export function parseTimestamp(value: string): string | null {
  const m = RFC3339.exec(value);
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number) as [
    number, number, number, number, number, number,
  ];
  if (hour > 23 || minute > 59 || second > 59) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  date.setUTCHours(hour, minute, second);
  if (m[8]) {
    const offsetHours = Number(m[9]);
    const offsetMinutes = Number(m[10]);
    if (offsetHours > 23 || offsetMinutes > 59) return null;
    const offset = (offsetHours * 60 + offsetMinutes) * 60_000;
    date.setTime(date.getTime() + (m[8] === "+" ? -offset : offset));
  }
  // An offset can push the UTC year outside the four digits we can store.
  if (date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) return null;
  const micros = (m[7] ?? "").slice(0, 6).padEnd(6, "0");
  return `${date.toISOString().slice(0, 19)}.${micros}Z`;
}

/** Formats a stored timestamp for the API: trailing fractional zeros are dropped. */
export function formatTimestamp(stored: string): string {
  return stored.replace(/\.?0*Z$/, "Z");
}

export function timestampFromMillis(millis: number): string {
  return new Date(millis).toISOString().replace("Z", "000Z");
}

export function millisFromTimestamp(stored: string): number {
  return Date.parse(`${stored.slice(0, 23)}Z`);
}
