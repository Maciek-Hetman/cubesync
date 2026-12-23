import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { LIST_SESSION_SOLVES, LIST_SESSIONS } from "../src/sync/history.ts";
import { api, createUser } from "./helpers.ts";

const STARTED = "2026-01-01T10:00:00.500000Z";
const UPDATED = "2026-01-01T10:00:00.000000Z";

/** Ids that sort by `n`. */
function id(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
}

async function addSession(userId: string, n: number, fields: { startedAt?: string; deleted?: boolean } = {}) {
  await env.DB.prepare(
    `INSERT INTO cube_sessions (user_id, id, name, event, kind, started_at, updated_at, deleted_at)
     VALUES (?, ?, 'name', '333', 'manual', ?, ?, ?)`,
  ).bind(userId, id(n), fields.startedAt ?? STARTED, UPDATED, fields.deleted ? UPDATED : null).run();
}

async function addSolve(
  userId: string, n: number, sessionId: string | null, fields: { solvedAt?: string; deleted?: boolean } = {},
) {
  await env.DB.prepare(
    `INSERT INTO solves (user_id, id, session_id, duration_ms, penalty, solved_at, event, updated_at, deleted_at)
     VALUES (?, ?, ?, 12345, 'plus_two', ?, '333', ?, ?)`,
  ).bind(userId, id(n), sessionId, fields.solvedAt ?? STARTED, UPDATED, fields.deleted ? UPDATED : null).run();
}

describe("GET /v1/sessions", () => {
  it("lists live sessions, newest first, with their live solve counts", async () => {
    const [user, other] = [await createUser(), await createUser()];
    await addSession(user.id, 1);
    await addSession(user.id, 2, { startedAt: "2026-01-02T10:00:00.000000Z" });
    await addSession(user.id, 3, { deleted: true });
    await addSession(other.id, 1);
    for (const n of [1, 2]) await addSolve(user.id, n, id(1));
    await addSolve(user.id, 3, id(1), { deleted: true });
    await addSolve(user.id, 4, null);
    await addSolve(other.id, 5, id(1));

    const { status, body } = await api("GET", "/v1/sessions", { token: user.token });
    expect(status).toBe(200);
    const session = { name: "name", event: "333", kind: "manual", archived: false, version: 1 };
    // toStrictEqual also proves that next_cursor, ended_at and deleted_at are absent.
    expect(body).toStrictEqual({
      sessions: [
        { id: id(2), ...session, started_at: "2026-01-02T10:00:00Z", updated_at: "2026-01-01T10:00:00Z", solve_count: 0 },
        { id: id(1), ...session, started_at: "2026-01-01T10:00:00.5Z", updated_at: "2026-01-01T10:00:00Z", solve_count: 2 },
      ],
      has_more: false,
    });
  });

  it("returns an empty array when there is nothing to list", async () => {
    const { token } = await createUser();
    expect((await api("GET", "/v1/sessions", { token })).body).toStrictEqual({ sessions: [], has_more: false });
  });

  it("pages through equal timestamps without gaps or repeats", async () => {
    const user = await createUser();
    for (let n = 1; n <= 5; n++) await addSession(user.id, n);
    const pages: number[] = [];
    const seen: string[] = [];
    let cursor = "";
    do {
      const { body } = await api("GET", `/v1/sessions?limit=2&cursor=${cursor}`, { token: user.token });
      pages.push(body.sessions.length);
      seen.push(...body.sessions.map((session: { id: string }) => session.id));
      expect(body.has_more).toBe("next_cursor" in body);
      cursor = body.next_cursor ?? "";
      if (cursor) expect(cursor).toBe(`2026-01-01T10:00:00.5Z,${seen.at(-1)}`);
    } while (cursor);
    expect(pages).toEqual([2, 2, 1]);
    expect(seen).toEqual([5, 4, 3, 2, 1].map(id));
  });

  it("does not announce another page when the last one is exactly full", async () => {
    const user = await createUser();
    for (const n of [1, 2]) await addSession(user.id, n);
    const { body } = await api("GET", "/v1/sessions?limit=2", { token: user.token });
    expect(body.sessions).toHaveLength(2);
    expect(body.has_more).toBe(false);
  });

  // Expected sizes were confirmed against the Go server.
  it.each([
    ["", 50], ["0", 50], ["-1", 50], ["abc", 50], ["1.5", 50], ["0x1", 50], ["%201", 50],
    ["99999999999999999999", 50], ["1", 1], ["%2B1", 1], ["007", 7], ["200", 200], ["201", 200], ["1000", 200],
  ])("limit=%s returns %i sessions", async (limit, count) => {
    const user = await manySessions();
    const { status, body } = await api("GET", `/v1/sessions?limit=${limit}`, { token: user.token });
    expect(status).toBe(200);
    expect(body.sessions).toHaveLength(count);
    expect(body.has_more).toBe(true);
  });

  it.each([
    "abc", ",", "2026-01-01T10:00:00Z,", `,${id(2)}`, "2026-01-01T10:00:00Z,nope", `2026-01-01,${id(2)}`,
    `2026-01-01T10:00:00+00:00,${id(2)}`, `2026-01-01T10:00:00Z,${id(2)},x`, id(2),
  ])("rejects the cursor %s", async (cursor) => {
    const { token } = await createUser();
    const { status, body } = await api("GET", `/v1/sessions?cursor=${cursor}`, { token });
    expect(status).toBe(400);
    expect(body).toEqual({ error: { code: "invalid_cursor", message: "cursor must be a timestamp,uuid pair" } });
  });

  it("normalizes cursor offsets, sub-microsecond digits and UUID case", async () => {
    const user = await createUser();
    for (const n of [1, 2, 3]) await addSession(user.id, n);
    for (const cursor of [
      `2026-01-01T12:00:00.5%2B02:00,${id(3)}`,
      `2026-01-01T10:00:00.5000009Z,${id(3)}`,
      `2026-01-01T10:00:00.5Z,{${id(3).toUpperCase()}}`,
    ]) {
      const { body } = await api("GET", `/v1/sessions?cursor=${cursor}`, { token: user.token });
      expect(body.sessions.map((session: { id: string }) => session.id)).toEqual([id(2), id(1)]);
    }
  });
});

let sharedUser: ReturnType<typeof createUser> | undefined;

/** A user with 201 sessions, shared by the limit cases. */
function manySessions() {
  sharedUser ??= (async () => {
    const user = await createUser();
    await env.DB.prepare(
      `INSERT INTO cube_sessions (user_id, id, event, kind, started_at, updated_at)
       SELECT ?1, value, '333', 'manual', ?2, ?2 FROM json_each(?3)`,
    ).bind(user.id, STARTED, JSON.stringify(Array.from({ length: 201 }, (_, n) => id(n)))).run();
    return user;
  })();
  return sharedUser;
}

describe("GET /v1/sessions/{id}/solves", () => {
  it("lists the live solves of one session, newest first", async () => {
    const [user, other] = [await createUser(), await createUser()];
    for (const n of [1, 2]) await addSession(user.id, n);
    await addSession(other.id, 1);
    await addSolve(user.id, 1, id(1), { solvedAt: "2026-01-01T10:00:00.000001Z" });
    await addSolve(user.id, 2, id(1), { solvedAt: "2026-01-01T10:00:00.000002Z" });
    await addSolve(user.id, 3, id(1), { deleted: true });
    await addSolve(user.id, 4, id(2));
    await addSolve(user.id, 5, null);
    await addSolve(other.id, 6, id(1));

    const path = `/v1/sessions/${id(1).toUpperCase()}/solves`;
    const first = await api("GET", `${path}?limit=1`, { token: user.token });
    expect(first.body).toStrictEqual({
      solves: [{
        id: id(2), session_id: id(1), duration_ms: 12345, penalty: "plus_two", solved_at: "2026-01-01T10:00:00.000002Z",
        scramble: "", event: "333", timing_device: "keyboard", version: 1, updated_at: "2026-01-01T10:00:00Z",
      }],
      next_cursor: `2026-01-01T10:00:00.000002Z,${id(2)}`,
      has_more: true,
    });
    const second = await api("GET", `${path}?limit=1&cursor=${first.body.next_cursor}`, { token: user.token });
    expect(second.body.solves.map((solve: { id: string }) => solve.id)).toEqual([id(1)]);
    expect(second.body.has_more).toBe(false);
  });

  it("returns an empty list for a session the user does not have", async () => {
    const [user, other] = [await createUser(), await createUser()];
    await addSession(other.id, 1);
    await addSolve(other.id, 1, id(1));
    const { status, body } = await api("GET", `/v1/sessions/${id(1)}/solves`, { token: user.token });
    expect(status).toBe(200);
    expect(body).toStrictEqual({ solves: [], has_more: false });
  });

  it("checks the session id before the cursor", async () => {
    const { token } = await createUser();
    const badId = await api("GET", "/v1/sessions/nope/solves?cursor=x", { token });
    expect(badId.status).toBe(400);
    expect(badId.body).toEqual({
      error: { code: "invalid_session_id", message: "session id must be a valid UUID" },
    });
    expect((await api("GET", `/v1/sessions/${id(1)}/solves?cursor=x`, { token })).body.error.code).toBe("invalid_cursor");
  });
});

describe("history access and query plans", () => {
  it("requires a verified user", async () => {
    const unverified = await createUser({ verified: false });
    for (const path of ["/v1/sessions", `/v1/sessions/${id(1)}/solves`]) {
      expect((await api("GET", path)).status).toBe(401);
      const { status, body } = await api("GET", path, { token: unverified.token });
      expect(status).toBe(403);
      expect(body.error.code).toBe("email_not_verified");
    }
  });

  it("walks the history indexes instead of sorting or scanning", async () => {
    const plan = async (sql: string, ...params: unknown[]) => {
      const { results } = await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...params).all<{ detail: string }>();
      return results.map(({ detail }) => detail);
    };
    expect(await plan(LIST_SESSIONS, "u", "t", "i", 1)).toEqual([
      "SEARCH cube_sessions USING INDEX cube_sessions_history_idx (user_id=? AND (started_at,id)<(?,?))",
      "CORRELATED SCALAR SUBQUERY 1",
      "SEARCH solves USING COVERING INDEX solves_user_session_idx (user_id=? AND session_id=?)",
    ]);
    expect(await plan(LIST_SESSION_SOLVES, "u", "s", "t", "i", 1)).toEqual([
      "SEARCH solves USING INDEX solves_user_session_idx (user_id=? AND session_id=? AND (solved_at,id)<(?,?))",
    ]);
  });
});
