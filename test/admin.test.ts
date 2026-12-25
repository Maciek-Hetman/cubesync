import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { requestType, resolveRange } from "../src/admin/service.ts";
import { cleanTelemetry, type ErrorEvent, flushTelemetry, recordError, recordRequest } from "../src/admin/telemetry.ts";
import { ApiError } from "../src/http.ts";
import { timestampFromMillis } from "../src/time.ts";
import { api, createUser } from "./helpers.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ERRORS = "/v1/admin/stats/errors";
const REQUESTS = "/v1/admin/stats/requests";
const TYPES = "/v1/admin/stats/request-types";

interface StatRow {
  bucket_hour: string;
  method: string;
  route: string;
  status_code: number;
  request_count: number;
  total_duration_ms: number;
  max_duration_ms: number;
}

async function statRows(): Promise<StatRow[]> {
  const { results } = await env.DB.prepare("SELECT * FROM request_stats_hourly ORDER BY route, method, status_code")
    .all<StatRow>();
  return results;
}

async function addStat(row: Partial<StatRow>): Promise<void> {
  const full = {
    bucket_hour: "2026-01-01T00:00:00.000000Z", method: "GET", route: "/v1/me", status_code: 200,
    request_count: 1, total_duration_ms: 0, max_duration_ms: 0, ...row,
  };
  await env.DB.prepare("INSERT INTO request_stats_hourly VALUES (?, ?, ?, ?, ?, ?, ?)").bind(
    full.bucket_hour, full.method, full.route, full.status_code,
    full.request_count, full.total_duration_ms, full.max_duration_ms,
  ).run();
}

async function addError(createdAt: string, userId: string | null = null): Promise<number> {
  const { meta } = await env.DB.prepare(
    `INSERT INTO request_errors (created_at, user_id, method, route, status_code, code, message)
     VALUES (?, ?, 'GET', '/x', 500, 'c', 'm')`,
  ).bind(createdAt, userId).run();
  return meta.last_row_id;
}

async function count(table: "request_errors" | "request_stats_hourly"): Promise<number> {
  return await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>("n") ?? 0;
}

/** Records waitUntil calls instead of running a request. */
function fakeExecution() {
  const promises: Promise<unknown>[] = [];
  const execution = {
    waitUntil: (promise: Promise<unknown>) => void promises.push(promise),
    passThroughOnException: () => {},
    props: {},
  } as ExecutionContext;
  return { execution, promises };
}

const event = { method: "POST", route: "/v1/sync", status: 200, durationMs: 10 };
const failure: ErrorEvent = {
  userId: null, method: "POST", route: "/v1/sync", status: 500, code: "internal_error", message: "boom",
};

beforeEach(async () => {
  await flushTelemetry(env.DB);
  await env.DB.batch([env.DB.prepare("DELETE FROM request_errors"), env.DB.prepare("DELETE FROM request_stats_hourly")]);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("telemetry", () => {
  it("aggregates requests and adds to what is already stored", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 7, 24, 10, 59, 59) });
    const { execution } = fakeExecution();
    for (const durationMs of [10, 20, 30]) recordRequest(env, execution, { ...event, durationMs });
    recordRequest(env, execution, { ...event, status: 409 });
    await flushTelemetry(env.DB);
    recordRequest(env, execution, { ...event, durationMs: 5 });
    vi.setSystemTime(Date.UTC(2026, 7, 24, 11));
    recordRequest(env, execution, { ...event, route: "", status: 0, durationMs: -4 });
    await flushTelemetry(env.DB);

    const bucket_hour = "2026-08-24T10:00:00.000000Z";
    const row = { bucket_hour, method: "POST", route: "/v1/sync" };
    expect(await statRows()).toEqual([
      { ...row, status_code: 200, request_count: 4, total_duration_ms: 65, max_duration_ms: 30 },
      { ...row, status_code: 409, request_count: 1, total_duration_ms: 10, max_duration_ms: 10 },
      {
        bucket_hour: "2026-08-24T11:00:00.000000Z", method: "POST", route: "unmatched", status_code: 200,
        request_count: 1, total_duration_ms: 0, max_duration_ms: 0,
      },
    ]);
  });

  it("stores errors with the time at which they happened", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 7, 24, 10) });
    const { execution } = fakeExecution();
    recordError(env, execution, { ...failure, userId: "u" });
    vi.setSystemTime(Date.UTC(2026, 7, 24, 10, 0, 4));
    recordError(env, execution, failure);
    vi.setSystemTime(Date.UTC(2026, 7, 24, 12));
    await flushTelemetry(env.DB);
    const { results } = await env.DB.prepare(
      "SELECT created_at, user_id, method, route, status_code, code, message FROM request_errors ORDER BY id",
    ).all();
    const row = { method: "POST", route: "/v1/sync", status_code: 500, code: "internal_error", message: "boom" };
    expect(results).toEqual([
      { created_at: "2026-08-24T10:00:00.000000Z", user_id: "u", ...row },
      { created_at: "2026-08-24T10:00:04.000000Z", user_id: null, ...row },
    ]);
  });

  it("skips health and admin statistics routes, and 401 and 429 errors", async () => {
    const { execution, promises } = fakeExecution();
    for (const route of ["/health/ready", "/v1/admin/stats/overview"]) {
      recordRequest(env, execution, { ...event, route });
      recordError(env, execution, { ...failure, route });
    }
    for (const status of [401, 429]) recordError(env, execution, { ...failure, status });
    expect(promises).toHaveLength(0);
    await flushTelemetry(env.DB);
    expect(await count("request_stats_hourly") + await count("request_errors")).toBe(0);
  });

  it("collapses methods made up by clients", async () => {
    const { execution } = fakeExecution();
    for (const method of ["GET", "HEAD", "get", "BREW", "X1", "X2"]) recordRequest(env, execution, { ...event, method });
    await flushTelemetry(env.DB);
    expect((await statRows()).map((row) => [row.method, row.request_count])).toEqual([["GET", 1], ["HEAD", 1], ["OTHER", 4]]);
  });

  it("drops events once a buffer is full", async () => {
    const { execution, promises } = fakeExecution();
    for (let i = 0; i < 5000; i++) {
      recordRequest(env, execution, event);
      recordError(env, execution, failure);
    }
    expect(promises).toHaveLength(1);
    await flushTelemetry(env.DB);
    expect((await statRows())[0]?.request_count).toBe(4096);
    expect(await count("request_errors")).toBe(4096);
  });

  it("writes once for many events, after the delay", async () => {
    const wait = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    const batch = vi.spyOn(env.DB, "batch");
    const { execution, promises } = fakeExecution();
    for (let i = 0; i < 50; i++) recordRequest(env, execution, { ...event, route: `/r${i}` });
    recordError(env, execution, failure);
    expect(batch).not.toHaveBeenCalled();
    await Promise.all(promises);
    expect(wait).toHaveBeenCalledExactlyOnceWith(2000);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toHaveLength(2);
    expect(await count("request_stats_hourly")).toBe(50);
  });

  it("neither loses nor repeats events that arrive during a flush", async () => {
    vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
    const { execution, promises } = fakeExecution();
    recordRequest(env, execution, event);
    const flushing = flushTelemetry(env.DB);
    recordRequest(env, execution, event);
    expect(promises).toHaveLength(2);
    await Promise.all([flushing, ...promises]);
    await flushTelemetry(env.DB);
    expect((await statRows())[0]?.request_count).toBe(2);
  });

  it("reschedules a flush whose request was cancelled", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 7, 24, 10) });
    const wait = vi.spyOn(scheduler, "wait").mockReturnValueOnce(new Promise(() => {})).mockResolvedValue(undefined);
    const { execution, promises } = fakeExecution();
    recordRequest(env, execution, event);
    vi.advanceTimersByTime(4000);
    recordRequest(env, execution, event);
    expect(wait).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    recordRequest(env, execution, event);
    expect(wait).toHaveBeenCalledTimes(2);
    await promises[1];
    expect((await statRows())[0]?.request_count).toBe(3);
  });

  it("logs and drops a batch that cannot be written, then recovers", async () => {
    vi.spyOn(env.DB, "batch").mockRejectedValueOnce(new Error("D1 is down"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { execution } = fakeExecution();
    recordRequest(env, execution, event);
    await flushTelemetry(env.DB);
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: "telemetry_flush_failed", requests: 1 }));
    recordRequest(env, execution, { ...event, status: 201 });
    await flushTelemetry(env.DB);
    expect((await statRows()).map((row) => row.status_code)).toEqual([201]);
  });

  it("records real requests, but not preflights, with their route pattern and user", async () => {
    const user = await createUser();
    await api("GET", "/v1/sessions/nope/solves", { token: user.token });
    await api("GET", "/v1/sessions/nope/solves");
    await api("GET", "/missing");
    await api("OPTIONS", "/v1/sync");
    await flushTelemetry(env.DB);
    expect((await statRows()).map((row) => [row.route, row.status_code, row.request_count])).toEqual([
      ["/v1/sessions/{id}/solves", 400, 1], ["/v1/sessions/{id}/solves", 401, 1], ["unmatched", 404, 1],
    ]);
    const { results } = await env.DB.prepare("SELECT user_id, route, code FROM request_errors").all();
    expect(results).toEqual([{ user_id: user.id, route: "/v1/sessions/{id}/solves", code: "invalid_session_id" }]);
  });
});

describe("cleanTelemetry", () => {
  it("deletes only expired rows", async () => {
    const now = Date.UTC(2026, 7, 24, 10);
    await addError(timestampFromMillis(now - 30 * DAY - 1));
    const kept = await addError(timestampFromMillis(now - 30 * DAY));
    await addStat({ bucket_hour: timestampFromMillis(now - 90 * DAY - HOUR) });
    await addStat({ bucket_hour: timestampFromMillis(now - 90 * DAY) });
    await cleanTelemetry(env.DB, now);
    expect(await env.DB.prepare("SELECT id FROM request_errors").all().then(({ results }) => results)).toEqual([{ id: kept }]);
    expect((await statRows()).map((row) => row.bucket_hour)).toEqual([timestampFromMillis(now - 90 * DAY)]);
  });

  it("works through a backlog larger than one chunk", async () => {
    await env.DB.prepare(
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)
       INSERT INTO request_errors (created_at, method, route, status_code, code, message)
       SELECT '2020-01-01T00:00:00.000000Z', 'GET', '/x', 500, 'c', 'm' FROM n`,
    ).run();
    const batch = vi.spyOn(env.DB, "batch");
    await cleanTelemetry(env.DB, Date.now());
    expect(await count("request_errors")).toBe(0);
    expect(batch).toHaveBeenCalledTimes(3);
  });
});

describe("resolveRange", () => {
  const now = Date.UTC(2026, 7, 24, 10, 15);
  const at = (offset: number) => timestampFromMillis(now + offset);

  it("defaults to the last 24 hours, hourly", () => {
    expect(resolveRange(now, null, null, "")).toEqual({ from: at(-DAY), to: at(0), interval: "hour" });
    expect(resolveRange(now, null, null, " DAY ").interval).toBe("day");
  });
  it("accepts exactly 90 days and not a microsecond more", () => {
    const from = "2026-01-01T00:00:00.000001Z";
    expect(resolveRange(now, from, "2026-04-01T00:00:00.000001Z", "").from).toBe(from);
    expect(() => resolveRange(now, from, "2026-04-01T00:00:00.000002Z", "")).toThrow("range cannot exceed 90 days");
  });
  it.each([
    ["an empty window", at(0), at(0), "hour", "invalid_range", "from must be earlier than to"],
    ["a reversed window", at(HOUR), at(0), "hour", "invalid_range", "from must be earlier than to"],
    ["a window that is too long", at(-100 * DAY), at(0), "hour", "invalid_range", "range cannot exceed 90 days"],
    ["an unknown interval", null, null, "week", "invalid_interval", "interval must be hour or day"],
    ["a missing end", at(0), null, "", "invalid_range", "from and to must both be provided"],
    ["a missing start", null, at(0), "", "invalid_range", "from and to must both be provided"],
  ])("rejects %s", (_name, from, to, interval, code, message) => {
    let error: unknown;
    try {
      resolveRange(now, from, to, interval);
    } catch (reason) {
      error = reason;
    }
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 400, code, message });
  });
});

describe("requestType", () => {
  it.each([
    ["/v1/auth/login", "auth"], ["/v1/auth", "other"], ["/v1/me", "account"], ["/v1/me/password", "account"],
    ["/v1/sync", "sync"], ["/v1/snapshot", "snapshot"], ["/v1/sessions", "sessions"],
    ["/v1/sessions/{id}/solves", "sessions"], ["/v1/stats", "stats"], ["/v1", "other"], ["unmatched", "other"],
  ])("files %s under %s", (route, type) => expect(requestType(route)).toBe(type));
});

describe("admin endpoints", () => {
  const RANGE = "from=2026-01-01T00:00:00Z&to=2026-01-03T00:00:00Z";
  const get = async (path: string) => api("GET", path, { token: (await createUser({ role: "admin" })).token });

  it("are for admins only", async () => {
    const { token } = await createUser();
    for (const path of ["/v1/admin/stats/overview", REQUESTS, TYPES, ERRORS]) {
      expect((await api("GET", path)).status).toBe(401);
      const { status, body } = await api("GET", path, { token });
      expect(status).toBe(403);
      expect(body).toEqual({ error: { code: "forbidden", message: "admin access is required" } });
      expect((await get(path)).status).toBe(200);
    }
  });

  it("count users, activity and data for the overview", async () => {
    const before = (await get("/v1/admin/stats/overview")).body;
    const now = Date.now();
    const addUser = async (age: number, verified: boolean) => {
      const { id } = await createUser({ verified });
      await env.DB.prepare("UPDATE users SET created_at = ? WHERE id = ?").bind(timestampFromMillis(now - age), id).run();
      return id;
    };
    const addDevice = (userId: string, age: number) => env.DB.prepare(
      "INSERT INTO devices (user_id, id, first_seen_at, last_seen_at) VALUES (?, ?, '', ?)",
    ).bind(userId, crypto.randomUUID(), timestampFromMillis(now - age)).run();
    const fresh = await addUser(HOUR, true);
    const recent = await addUser(3 * DAY, false);
    const old = await addUser(20 * DAY, true);
    await addUser(40 * DAY, true);
    // Two devices of one user count as one active user.
    for (const [user, age] of [[fresh, HOUR], [fresh, 2 * HOUR], [recent, 3 * DAY], [old, 20 * DAY], [old, 40 * DAY]] as const) {
      await addDevice(user, age);
    }
    await env.DB.prepare(
      "INSERT INTO cube_sessions (user_id, id, event, kind, started_at, updated_at) VALUES (?, 's', '333', 'manual', '', '')",
    ).bind(fresh).run();
    await env.DB.prepare(
      `INSERT INTO solves (user_id, id, duration_ms, penalty, solved_at, event, updated_at, deleted_at)
       VALUES (?1, 'a', 1, 'none', '', '333', '', NULL), (?1, 'b', 1, 'none', '', '333', '', '')`,
    ).bind(fresh).run();

    const after = (await get("/v1/admin/stats/overview")).body;
    expect(Object.keys(after)).toEqual([
      "total_users", "verified_users", "new_users_24h", "new_users_7d", "new_users_30d",
      "active_users_24h", "active_users_7d", "active_users_30d", "total_devices", "total_sessions", "total_solves",
    ]);
    const added = Object.fromEntries(Object.keys(after).map((key) => [key, after[key] - before[key]]));
    // Includes the admin created for the second call; deleted solves count, as they always did.
    expect(added).toEqual({
      total_users: 5, verified_users: 4, new_users_24h: 2, new_users_7d: 3, new_users_30d: 4,
      active_users_24h: 1, active_users_7d: 2, active_users_30d: 3, total_devices: 5, total_sessions: 1, total_solves: 2,
    });
  });

  it("report requests per hour or per UTC day, end exclusive", async () => {
    await addStat({ bucket_hour: "2025-12-31T23:00:00.000000Z", request_count: 100 });
    await addStat({ request_count: 3, total_duration_ms: 10, max_duration_ms: 9 });
    await addStat({ status_code: 304 });
    await addStat({ status_code: 404 });
    await addStat({ bucket_hour: "2026-01-01T23:00:00.000000Z", status_code: 503, total_duration_ms: 20, max_duration_ms: 20 });
    await addStat({ bucket_hour: "2026-01-02T00:00:00.000000Z", method: "OPTIONS", status_code: 101 });
    await addStat({ bucket_hour: "2026-01-03T00:00:00.000000Z", request_count: 100 });

    const none = { status_2xx: 0, status_3xx: 0, status_4xx: 0, status_5xx: 0 };
    const hourly = await get(`${REQUESTS}?${RANGE}`);
    expect(hourly.body).toStrictEqual({
      from: "2026-01-01T00:00:00Z", to: "2026-01-03T00:00:00Z", interval: "hour",
      points: [
        {
          bucket: "2026-01-01T00:00:00Z", request_count: 5, ...none, status_2xx: 3, status_3xx: 1, status_4xx: 1,
          average_duration_ms: 2, max_duration_ms: 9,
        },
        {
          bucket: "2026-01-01T23:00:00Z", request_count: 1, ...none, status_5xx: 1,
          average_duration_ms: 20, max_duration_ms: 20,
        },
        { bucket: "2026-01-02T00:00:00Z", request_count: 1, ...none, average_duration_ms: 0, max_duration_ms: 0 },
      ],
    });
    const daily = await get(`${REQUESTS}?${RANGE}&interval=Day`);
    expect(daily.body.interval).toBe("day");
    expect(daily.body.points).toStrictEqual([
      {
        bucket: "2026-01-01T00:00:00Z", request_count: 6, status_2xx: 3, status_3xx: 1, status_4xx: 1, status_5xx: 1,
        average_duration_ms: 5, max_duration_ms: 20,
      },
      { bucket: "2026-01-02T00:00:00Z", request_count: 1, ...none, average_duration_ms: 0, max_duration_ms: 0 },
    ]);
  });

  it("report requests per type, busiest first and then by name", async () => {
    for (const [route, request_count] of [
      ["/v1/sync", 5], ["/v1/auth/login", 2], ["/v1/auth/refresh", 3], ["/v1/stats", 9], ["unmatched", 1],
    ] as const) await addStat({ route, request_count });
    const { body } = await get(`${TYPES}?${RANGE}`);
    expect(body).toStrictEqual({
      from: "2026-01-01T00:00:00Z", to: "2026-01-03T00:00:00Z", interval: "hour",
      types: [
        { type: "stats", request_count: 9 }, { type: "auth", request_count: 5 },
        { type: "sync", request_count: 5 }, { type: "other", request_count: 1 },
      ],
    });
  });

  // Responses confirmed against the Go server.
  it.each([
    ["from=x&interval=week", "invalid_range", "from must be an RFC3339 timestamp"],
    ["to=2026-01-01", "invalid_range", "to must be an RFC3339 timestamp"],
    ["from=2026-01-01T00:00:00Z&interval=week", "invalid_interval", "interval must be hour or day"],
    ["from=2026-01-01T00:00:00Z", "invalid_range", "from and to must both be provided"],
    ["from=0001-01-01T00:00:00Z&to=0001-01-02T00:00:00Z", "invalid_range", "from and to must both be provided"],
    ["from=2026-01-01T00:00:00Z&to=2026-01-01T00:00:00Z", "invalid_range", "from must be earlier than to"],
    ["from=2026-01-01T00:00:00Z&to=2026-04-01T00:00:00.000001Z", "invalid_range", "range cannot exceed 90 days"],
  ])("reject the range %s", async (query, code, message) => {
    for (const path of [REQUESTS, TYPES]) {
      const { status, body } = await get(`${path}?${query}`);
      expect(status).toBe(400);
      expect(body).toEqual({ error: { code, message } });
    }
  });

  it.each([
    ["before=x&before_id=x&limit=x", "invalid_cursor", "before must be an RFC3339 timestamp"],
    ["before_id=x&limit=x", "invalid_cursor", "before_id must be an integer"],
    ["before_id=1.0", "invalid_cursor", "before_id must be an integer"],
    ["before_id=9223372036854775808", "invalid_cursor", "before_id must be an integer"],
    ["limit=abc", "invalid_limit", "limit must be an integer between 1 and 100"],
    ["limit=0", "invalid_limit", "limit must be an integer between 1 and 100"],
    ["limit=101", "invalid_limit", "limit must be an integer between 1 and 100"],
  ])("reject the error query %s", async (query, code, message) => {
    const { status, body } = await get(`${ERRORS}?${query}`);
    expect(status).toBe(400);
    expect(body).toEqual({ error: { code, message } });
  });

  it("page through errors that share a timestamp", async () => {
    const at = "2025-12-01T00:00:00.123456Z";
    const ids = [await addError(at, "u"), await addError(at), await addError(at)];
    const first = await get(`${ERRORS}?limit=2`);
    const row = { created_at: at, method: "GET", route: "/x", status: 500, code: "c", message: "m" };
    expect(first.body).toStrictEqual({
      errors: [{ id: ids[2], ...row }, { id: ids[1], ...row }], next_cursor: at, next_cursor_id: ids[1],
    });
    const second = await get(
      `${ERRORS}?limit=2&before=${first.body.next_cursor}&before_id=${first.body.next_cursor_id}`,
    );
    expect(second.body).toStrictEqual({ errors: [{ id: ids[0], ...row, user_id: "u" }], next_cursor: null });
  });

  it("compare the before position with microsecond precision", async () => {
    await addError("2025-12-01T00:00:00.123456Z");
    const found = async (query: string) => (await get(`${ERRORS}?${query}`)).body.errors.length;
    expect(await found("before=2025-12-01T00:00:00.123455Z")).toBe(0);
    // Without an id, or with 0, everything at that exact time is included.
    expect(await found("before=2025-12-01T00:00:00.123456Z")).toBe(1);
    expect(await found("before=2025-12-01T00:00:00.123456Z&before_id=0")).toBe(1);
    expect(await found("before=2025-12-01T00:00:00.123456Z&before_id=9223372036854775807")).toBe(1);
    expect(await found("before=2025-12-01T00:00:00.123456Z&before_id=-1")).toBe(0);
    expect(await found("before=2025-12-01T00:00:00.123457Z&before_id=-1")).toBe(1);
    // Year 1 is the zero time, which means now.
    expect(await found("before=0001-01-01T00:00:00Z")).toBe(1);
  });

  it("find errors through the index without sorting", async () => {
    const prepare = vi.spyOn(env.DB, "prepare");
    await get(ERRORS);
    const sql = prepare.mock.calls.map(([text]) => text).find((text) => text.includes("FROM request_errors")) ?? "";
    prepare.mockRestore();
    const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind("t", "1", 1).all<{ detail: string }>();
    expect(results.map(({ detail }) => detail)).toEqual([
      "SEARCH request_errors USING INDEX request_errors_created_at_idx (created_at<?)",
    ]);
  });
});
