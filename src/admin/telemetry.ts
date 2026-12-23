// Request and error telemetry. Events are buffered in the isolate and written
// together, so a request never waits for telemetry and a busy isolate makes
// one small write every couple of seconds.

import { jsonChunks } from "../db.ts";
import { timestampFromMillis } from "../time.ts";

export interface RequestEvent {
  method: string;
  /** Route pattern, or empty when no route matched. */
  route: string;
  status: number;
  durationMs: number;
}

export interface ErrorEvent {
  userId: string | null;
  method: string;
  route: string;
  status: number;
  code: string;
  message: string;
}

const MAX_BUFFERED = 4096;
const FLUSH_DELAY_MS = 2000;
// A flush that has not started by now lost its request context and never will.
const FLUSH_OVERDUE_MS = 5000;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const ERROR_RETENTION_MS = 30 * DAY_MS;
const STATS_RETENTION_MS = 90 * DAY_MS;
const CLEANUP_CHUNK = 5000;
const MAX_CLEANUP_ROUNDS = 20;

const KNOWN_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

// Shared by all requests of the isolate, so these hold plain data only: objects
// that belong to one request (env, ctx, promises) must not be used from another.
let requests: (RequestEvent & { bucketHour: string })[] = [];
let errors: (ErrorEvent & { createdAt: string })[] = [];
/** Until this time a flush is pending and new events just join the buffers. */
let flushPendingUntil = 0;

export function recordRequest(env: Env, execution: ExecutionContext, event: RequestEvent): void {
  if (isInternalRoute(event.route)) return;
  if (requests.length < MAX_BUFFERED) {
    requests.push({
      bucketHour: timestampFromMillis(Math.floor(Date.now() / HOUR_MS) * HOUR_MS),
      // Clients choose the method. Collapsing unknown ones bounds the number of distinct rows.
      method: KNOWN_METHODS.includes(event.method) ? event.method : "OTHER",
      route: event.route || "unmatched",
      status: event.status > 0 ? event.status : 200,
      durationMs: Math.max(event.durationMs, 0),
    });
  }
  scheduleFlush(env, execution);
}

export function recordError(env: Env, execution: ExecutionContext, event: ErrorEvent): void {
  // 401s are routine, and logging 429s would turn a flood into database writes.
  if (isInternalRoute(event.route) || event.status === 401 || event.status === 429) return;
  if (errors.length < MAX_BUFFERED) {
    errors.push({ ...event, route: event.route || "unmatched", createdAt: timestampFromMillis(Date.now()) });
  }
  scheduleFlush(env, execution);
}

function isInternalRoute(route: string): boolean {
  return route.startsWith("/health/") || route.startsWith("/v1/admin/stats");
}

function scheduleFlush(env: Env, execution: ExecutionContext): void {
  const now = Date.now();
  if (now < flushPendingUntil) return;
  flushPendingUntil = now + FLUSH_OVERDUE_MS;
  execution.waitUntil(scheduler.wait(FLUSH_DELAY_MS).then(() => flushTelemetry(env.DB)));
}

/** Writes everything buffered so far. A failed write is logged and its events are dropped. */
export async function flushTelemetry(db: D1Database): Promise<void> {
  // Take the buffers before the first await: later events go to fresh ones and schedule their own flush.
  const [requestBatch, errorBatch] = [requests, errors];
  requests = [];
  errors = [];
  flushPendingUntil = 0;
  if (requestBatch.length === 0 && errorBatch.length === 0) return;

  try {
    await db.batch([
      ...jsonChunks(requestBatch).map((chunk) => db.prepare(
        `INSERT INTO request_stats_hourly
           (bucket_hour, method, route, status_code, request_count, total_duration_ms, max_duration_ms)
         SELECT value ->> 'bucketHour', value ->> 'method', value ->> 'route', value ->> 'status',
           count(*), sum(value ->> 'durationMs'), max(value ->> 'durationMs')
         FROM json_each(?) GROUP BY 1, 2, 3, 4
         ON CONFLICT (bucket_hour, method, route, status_code) DO UPDATE SET
           request_count = request_count + excluded.request_count,
           total_duration_ms = total_duration_ms + excluded.total_duration_ms,
           max_duration_ms = max(max_duration_ms, excluded.max_duration_ms)`,
      ).bind(chunk)),
      ...jsonChunks(errorBatch).map((chunk) => db.prepare(
        `INSERT INTO request_errors (created_at, user_id, method, route, status_code, code, message)
         SELECT value ->> 'createdAt', value ->> 'userId', value ->> 'method', value ->> 'route',
           value ->> 'status', value ->> 'code', value ->> 'message'
         FROM json_each(?)`,
      ).bind(chunk)),
    ]);
  } catch (error) {
    console.error({
      message: "telemetry_flush_failed", error: String(error),
      requests: requestBatch.length, errors: errorBatch.length,
    });
  }
}

/** Deletes expired telemetry in bounded chunks. Whatever is left over waits for the next run. */
export async function cleanTelemetry(db: D1Database, now: number): Promise<void> {
  const deleteErrors = db.prepare(
    `DELETE FROM request_errors WHERE id IN (
       SELECT id FROM request_errors WHERE created_at < ? ORDER BY created_at LIMIT ?)`,
  ).bind(timestampFromMillis(now - ERROR_RETENTION_MS), CLEANUP_CHUNK);
  const deleteStats = db.prepare(
    `DELETE FROM request_stats_hourly WHERE (bucket_hour, method, route, status_code) IN (
       SELECT bucket_hour, method, route, status_code FROM request_stats_hourly WHERE bucket_hour < ? LIMIT ?)`,
  ).bind(timestampFromMillis(now - STATS_RETENTION_MS), CLEANUP_CHUNK);
  for (let round = 0; round < MAX_CLEANUP_ROUNDS; round++) {
    const results = await db.batch([deleteErrors, deleteStats]);
    if (results.every(({ meta }) => meta.changes < CLEANUP_CHUNK)) return;
  }
}
