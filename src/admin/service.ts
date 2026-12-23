import { ApiError } from "../http.ts";
import { formatTimestamp, millisFromTimestamp, timestampFromMillis } from "../time.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 90;

/** A validated reporting window. `from` and `to` are stored timestamps. */
export interface StatsRange {
  from: string;
  to: string;
  interval: "hour" | "day";
}

/** Applies the defaults (the last 24 hours, hourly) and rejects unusable windows. */
export function resolveRange(now: number, from: string | null, to: string | null, interval: string): StatsRange {
  const unit = interval.trim().toLowerCase() || "hour";
  if (unit !== "hour" && unit !== "day") throw new ApiError(400, "invalid_interval", "interval must be hour or day");
  if (from === null && to === null) {
    return { from: timestampFromMillis(now - DAY_MS), to: timestampFromMillis(now), interval: unit };
  }
  if (from === null || to === null) throw new ApiError(400, "invalid_range", "from and to must both be provided");
  if (from >= to) throw new ApiError(400, "invalid_range", "from must be earlier than to");
  // Milliseconds first, then the three microsecond digits that they leave out.
  const excess = millisFromTimestamp(to) - millisFromTimestamp(from) - MAX_RANGE_DAYS * DAY_MS;
  if (excess > 0 || (excess === 0 && to.slice(23) > from.slice(23))) {
    throw new ApiError(400, "invalid_range", `range cannot exceed ${MAX_RANGE_DAYS} days`);
  }
  return { from, to, interval: unit };
}

export async function overview(db: D1Database, now: number): Promise<Record<string, number> | null> {
  return db.prepare(
    `SELECT u.*, d.*,
       (SELECT count(*) FROM cube_sessions) AS total_sessions,
       (SELECT count(*) FROM solves) AS total_solves
     FROM (
       SELECT count(*) AS total_users,
         count(email_verified_at) AS verified_users,
         count(*) FILTER (WHERE created_at >= ?1) AS new_users_24h,
         count(*) FILTER (WHERE created_at >= ?2) AS new_users_7d,
         count(*) FILTER (WHERE created_at >= ?3) AS new_users_30d
       FROM users
     ) AS u, (
       SELECT count(DISTINCT user_id) FILTER (WHERE last_seen_at >= ?1) AS active_users_24h,
         count(DISTINCT user_id) FILTER (WHERE last_seen_at >= ?2) AS active_users_7d,
         count(DISTINCT user_id) FILTER (WHERE last_seen_at >= ?3) AS active_users_30d,
         count(*) AS total_devices
       FROM devices
     ) AS d`,
  ).bind(...[1, 7, 30].map((days) => timestampFromMillis(now - days * DAY_MS))).first<Record<string, number>>();
}

interface RequestSeriesRow {
  bucket: string;
  request_count: number;
  status_2xx: number;
  status_3xx: number;
  status_4xx: number;
  status_5xx: number;
  total_duration_ms: number;
  max_duration_ms: number;
}

export async function requestSeries(db: D1Database, { from, to, interval }: StatsRange) {
  const { results } = await db.prepare(
    `SELECT iif(?3 = 'day', substr(bucket_hour, 1, 10) || 'T00:00:00.000000Z', bucket_hour) AS bucket,
       sum(request_count) AS request_count,
       sum(iif(status_code BETWEEN 200 AND 299, request_count, 0)) AS status_2xx,
       sum(iif(status_code BETWEEN 300 AND 399, request_count, 0)) AS status_3xx,
       sum(iif(status_code BETWEEN 400 AND 499, request_count, 0)) AS status_4xx,
       sum(iif(status_code >= 500, request_count, 0)) AS status_5xx,
       sum(total_duration_ms) AS total_duration_ms,
       max(max_duration_ms) AS max_duration_ms
     FROM request_stats_hourly
     WHERE bucket_hour >= ?1 AND bucket_hour < ?2
     GROUP BY bucket ORDER BY bucket`,
  ).bind(from, to, interval).all<RequestSeriesRow>();
  return results.map(({ bucket, total_duration_ms, max_duration_ms, ...counts }) => ({
    bucket: formatTimestamp(bucket),
    ...counts,
    average_duration_ms: counts.request_count > 0 ? total_duration_ms / counts.request_count : 0,
    max_duration_ms,
  }));
}

/** Request counts per API area, busiest first. */
export async function requestTypes(db: D1Database, { from, to }: StatsRange) {
  const { results } = await db.prepare(
    `SELECT route, sum(request_count) AS request_count FROM request_stats_hourly
     WHERE bucket_hour >= ? AND bucket_hour < ? GROUP BY route`,
  ).bind(from, to).all<{ route: string; request_count: number }>();
  const counts = new Map<string, number>();
  for (const { route, request_count } of results) {
    const type = requestType(route);
    counts.set(type, (counts.get(type) ?? 0) + request_count);
  }
  return Array.from(counts, ([type, request_count]) => ({ type, request_count }))
    .sort((a, b) => b.request_count - a.request_count || (a.type < b.type ? -1 : 1));
}

export function requestType(route: string): string {
  if (route.startsWith("/v1/auth/")) return "auth";
  if (route.startsWith("/v1/me")) return "account";
  if (route === "/v1/sync") return "sync";
  if (route === "/v1/snapshot") return "snapshot";
  if (route.startsWith("/v1/sessions")) return "sessions";
  if (route.startsWith("/v1/stats")) return "stats";
  return "other";
}

interface ErrorRow {
  id: number;
  created_at: string;
  user_id: string | null;
  method: string;
  route: string;
  status: number;
  code: string;
  message: string;
}

/** One page of logged errors, newest first, strictly before the (`before`, `beforeId`) position. */
export async function listErrors(db: D1Database, before: string, beforeId: bigint, limit: number) {
  // D1 cannot bind 64-bit integers, so the id travels as text.
  const { results } = await db.prepare(
    `SELECT id, created_at, user_id, method, route, status_code AS status, code, message
     FROM request_errors WHERE (created_at, id) < (?, CAST(? AS INTEGER))
     ORDER BY created_at DESC, id DESC LIMIT ?`,
  ).bind(before, beforeId.toString(), limit).all<ErrorRow>();
  const last = results.length === limit ? results.at(-1) : undefined;
  return {
    errors: results.map((row) => ({
      ...row, created_at: formatTimestamp(row.created_at), user_id: row.user_id ?? undefined,
    })),
    next_cursor: last ? formatTimestamp(last.created_at) : null,
    next_cursor_id: last?.id,
  };
}
