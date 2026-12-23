import { ApiError, type AuthedContext, type Route } from "../http.ts";
import { parseInt64 } from "../integer.ts";
import { formatTimestamp, parseTimestamp } from "../time.ts";
import { MAX_UUID, parseUUID } from "../uuid.ts";
import { type SessionRow, sessionToJSON, type SolveRow, solveToJSON } from "./models.ts";

export const historyRoutes: Route[] = [
  {
    method: "GET", path: "/v1/sessions", auth: "verified", handler: listSessions,
    failureMessage: "could not list sessions",
  },
  {
    method: "GET", path: "/v1/sessions/{id}/solves", auth: "verified", handler: listSessionSolves,
    failureMessage: "could not list solves",
  },
];

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** Position of a row in a listing that is ordered by time and id, newest first. */
interface Cursor {
  time: string;
  id: string;
}

const FIRST_PAGE: Cursor = { time: "9999-12-31T23:59:59.000000Z", id: MAX_UUID };

// Without the hint SQLite counts by scanning all of the user's solves for every session.
export const LIST_SESSIONS =
  `SELECT id, name, event, kind, started_at, ended_at, archived, version, updated_at, deleted_at,
     (SELECT count(*) FROM solves INDEXED BY solves_user_session_idx
      WHERE solves.user_id = cube_sessions.user_id AND solves.session_id = cube_sessions.id
        AND solves.deleted_at IS NULL) AS solve_count
   FROM cube_sessions
   WHERE user_id = ? AND deleted_at IS NULL AND (started_at, id) < (?, ?)
   ORDER BY started_at DESC, id DESC LIMIT ?`;

export const LIST_SESSION_SOLVES =
  `SELECT id, session_id, duration_ms, penalty, solved_at, scramble, event, timing_device, version, updated_at,
     deleted_at
   FROM solves
   WHERE user_id = ? AND session_id = ? AND deleted_at IS NULL AND (solved_at, id) < (?, ?)
   ORDER BY solved_at DESC, id DESC LIMIT ?`;

async function listSessions({ env, url, user }: AuthedContext): Promise<Response> {
  const limit = parseLimit(url.searchParams);
  const before = parseCursor(url.searchParams);
  const { results } = await env.DB.prepare(LIST_SESSIONS)
    .bind(user.userId, before.time, before.id, limit + 1).all<SessionRow & { solve_count: number }>();
  const page = paginate(results, limit, (row) => ({ time: row.started_at, id: row.id }));
  return Response.json({
    sessions: page.rows.map((row) => ({ ...sessionToJSON(row), solve_count: row.solve_count })),
    next_cursor: page.nextCursor,
    has_more: page.hasMore,
  });
}

async function listSessionSolves({ env, url, user, params }: AuthedContext): Promise<Response> {
  const sessionId = parseUUID(params.id ?? "");
  if (sessionId === null) throw new ApiError(400, "invalid_session_id", "session id must be a valid UUID");
  const limit = parseLimit(url.searchParams);
  const before = parseCursor(url.searchParams);
  const { results } = await env.DB.prepare(LIST_SESSION_SOLVES)
    .bind(user.userId, sessionId, before.time, before.id, limit + 1).all<SolveRow>();
  const page = paginate(results, limit, (row) => ({ time: row.solved_at, id: row.id }));
  return Response.json({
    solves: page.rows.map(solveToJSON),
    next_cursor: page.nextCursor,
    has_more: page.hasMore,
  });
}

/** Splits off the extra row that was fetched to learn whether another page follows. */
function paginate<Row>(fetched: Row[], limit: number, position: (row: Row) => Cursor) {
  const hasMore = fetched.length > limit;
  const rows = fetched.slice(0, limit);
  const last = hasMore ? rows.at(-1) : undefined;
  return { rows, hasMore, nextCursor: last && formatCursor(position(last)) };
}

/** Cursors are "timestamp,uuid" text that clients treat as opaque. */
function formatCursor({ time, id }: Cursor): string {
  return `${formatTimestamp(time)},${id}`;
}

function parseCursor(query: URLSearchParams): Cursor {
  const raw = query.get("cursor");
  if (!raw) return FIRST_PAGE;
  const comma = raw.indexOf(",");
  const time = comma < 0 ? null : parseTimestamp(raw.slice(0, comma));
  const id = parseUUID(raw.slice(comma + 1));
  if (time === null || id === null) {
    throw new ApiError(400, "invalid_cursor", "cursor must be a timestamp,uuid pair");
  }
  return { time, id };
}

/** Unusable limits read as the default and large ones are capped, never rejected. */
function parseLimit(query: URLSearchParams): number {
  const limit = parseInt64(query.get("limit") ?? "");
  if (limit === null || limit <= 0n) return DEFAULT_LIMIT;
  return limit > MAX_LIMIT ? MAX_LIMIT : Number(limit);
}
