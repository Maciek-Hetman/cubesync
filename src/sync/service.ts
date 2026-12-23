import type { Config } from "../config.ts";
import { guard, isGuardFailure, jsonChunks } from "../db.ts";
import { ApiError, byteLength } from "../http.ts";
import { formatTimestamp, timestampFromMillis } from "../time.ts";
import { ZERO_UUID } from "../uuid.ts";
import { type Device, rejectNulCharacters, upsertDevice } from "./device.ts";
import { SESSION_COLUMNS, type SessionRow, SOLVE_COLUMNS, type SolveRow } from "./models.ts";
import {
  applyMutations, type Mutation, type Outcome, type PlannedMutation, planMutation, type SyncResult, type SyncState,
} from "./mutations.ts";

const MAX_DEVICE_NAME_BYTES = 120;
const MAX_DEVICE_PLATFORM_BYTES = 40;

/** Estimated size of a change in the response, not counting its data. */
const CHANGE_ENVELOPE_BYTES = 200;

const MAX_ATTEMPTS = 8;
const BASE_BACKOFF_MS = 50;
const MAX_BACKOFF_MS = 1000;

export interface SyncRequest {
  cursor: number;
  device: Device;
  mutations: Mutation[];
  limit: number;
}

export interface SyncResponse {
  outcomes: Outcome[];
  changes: Change[];
  next_cursor: number;
  has_more: boolean;
}

interface Change {
  cursor: number;
  entity: string;
  entity_id: string;
  operation: string;
  version: number;
  data: unknown;
  changed_at: string;
}

interface ChangeRow {
  change_id: number;
  entity_type: string;
  entity_id: string;
  operation: string;
  version: number;
  payload: string;
  created_at: string;
}

/** `slim` selects the smaller delete and conflict payloads of protocol v2. */
export async function sync(
  db: D1Database, config: Config, userId: string, request: SyncRequest, slim: boolean,
): Promise<SyncResponse> {
  validateRequest(request, config.maxSyncMutations);
  const limit = request.limit > 0 && request.limit <= config.maxSyncChanges ? request.limit : config.maxSyncChanges;
  const { outcomes, rows } = request.mutations.length === 0
    ? await pull(db, config, userId, request, limit)
    : await push(db, config, userId, request, limit, slim);
  return { outcomes, ...changesPage(rows, request.cursor, limit, config.maxSyncResponseBytes, slim) };
}

function validateRequest({ cursor, device, mutations }: SyncRequest, maxMutations: number): void {
  if (cursor < 0) throw new ApiError(400, "invalid_cursor", "cursor cannot be negative");
  if (device.id === ZERO_UUID) throw new ApiError(400, "invalid_device", "device.id is required");
  if (byteLength(device.name) > MAX_DEVICE_NAME_BYTES || byteLength(device.platform) > MAX_DEVICE_PLATFORM_BYTES) {
    throw new ApiError(400, "invalid_device", "device metadata is too long");
  }
  rejectNulCharacters(device);
  if (mutations.length > maxMutations) {
    throw new ApiError(400, "too_many_mutations", `at most ${maxMutations} mutations are allowed`);
  }
  const seen = new Set<string>();
  for (const { id } of mutations) {
    if (id === ZERO_UUID) throw new ApiError(400, "invalid_mutation_id", "every mutation id must be a non-zero UUID");
    if (seen.has(id)) {
      throw new ApiError(400, "duplicate_mutation_id", "mutation ids must be unique within a request");
    }
    seen.add(id);
  }
}

interface SyncData {
  outcomes: Outcome[];
  /** Changes after the request cursor: one more than the page limit when there are further ones. */
  rows: ChangeRow[];
}

// Whether changes after cursor ?2 of user ?1 may have been pruned. ?3 is the
// activity cutoff, which must be the one retention uses. The oldest remaining
// change is checked as well because the lowest acknowledged cursor falls again
// when a new device appears after a prune. Retention always keeps the change at
// the lowest acknowledged cursor, so an up-to-date client is never rejected.
const CURSOR_EXPIRED = `coalesce(?2 > 0 AND (
    ?2 < (SELECT min(last_ack_cursor) FROM devices WHERE user_id = ?1 AND last_seen_at > ?3)
    OR ?2 < (SELECT min(change_id) FROM change_log WHERE user_id = ?1)
  ), 0)`;

function cursorExpiredError(): ApiError {
  return new ApiError(409, "cursor_expired", "your sync cursor has expired; perform a full resync");
}

async function pull(
  db: D1Database, config: Config, userId: string, { cursor, device }: SyncRequest, limit: number,
): Promise<SyncData> {
  const now = Date.now();
  try {
    const results = await db.batch([
      guard(db, `NOT ${CURSOR_EXPIRED}`, userId, cursor, activityCutoff(config, now)),
      upsertDevice(db, userId, device, cursor, timestampFromMillis(now)),
      selectChanges(db, userId, cursor, limit),
    ]);
    return { outcomes: [], rows: results.at(-1)!.results as ChangeRow[] };
  } catch (error) {
    throw isGuardFailure(error) ? cursorExpiredError() : error;
  }
}

/**
 * Applies the mutations and pulls in one atomic batch. The batch only commits
 * if no other push of this user committed since the state was read (each one
 * increments users.sync_revision); otherwise everything is decided again.
 */
async function push(
  db: D1Database, config: Config, userId: string, request: SyncRequest, limit: number, slim: boolean,
): Promise<SyncData> {
  const { cursor, device } = request;
  const mutations = request.mutations.map(planMutation);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (attempt > 0) await scheduler.wait(Math.random() * Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS));
    const millis = Date.now();
    const cutoff = activityCutoff(config, millis);
    const { revision, state } = await readState(db, userId, cursor, cutoff, device.id, mutations);
    const now = timestampFromMillis(millis);
    const result = applyMutations(mutations, state, now, slim);
    try {
      const results = await db.batch([
        guard(
          db,
          `EXISTS (SELECT 1 FROM users WHERE id = ?1 AND sync_revision = ?4) AND NOT ${CURSOR_EXPIRED}`,
          userId, cursor, cutoff, revision,
        ),
        db.prepare("UPDATE users SET sync_revision = sync_revision + 1 WHERE id = ?").bind(userId),
        upsertDevice(db, userId, device, cursor, now),
        ...writeResult(db, userId, device.id, result, now),
        selectChanges(db, userId, cursor, limit),
      ]);
      return { outcomes: result.outcomes, rows: results.at(-1)!.results as ChangeRow[] };
    } catch (error) {
      if (!isGuardFailure(error)) throw error;
    }
  }
  throw new Error(`sync gave up after ${MAX_ATTEMPTS} conflicting attempts`);
}

/** Reads one consistent snapshot of everything the mutations depend on. */
async function readState(
  db: D1Database, userId: string, cursor: number, cutoff: string, deviceId: string,
  mutations: readonly PlannedMutation[],
): Promise<{ revision: number; state: SyncState }> {
  const sessionIds = new Set<string>();
  const solveIds = new Set<string>();
  for (const { action, entityId } of mutations) {
    if (action.type === "reject") continue;
    (action.entity === "session" ? sessionIds : solveIds).add(entityId);
    if (action.type === "upsert" && action.entity === "solve" && action.row.session_id) {
      sessionIds.add(action.row.session_id);
    }
  }

  const results = await db.batch([
    db.prepare(`SELECT sync_revision, ${CURSOR_EXPIRED} AS expired FROM users WHERE id = ?1`)
      .bind(userId, cursor, cutoff),
    db.prepare(
      `SELECT mutation_id, outcome FROM processed_mutations
       WHERE user_id = ? AND device_id = ? AND mutation_id IN (SELECT value FROM json_each(?))`,
    ).bind(userId, deviceId, JSON.stringify(mutations.map((mutation) => mutation.id))),
    selectByIds(db, "cube_sessions", SESSION_COLUMNS, userId, sessionIds),
    selectByIds(db, "solves", SOLVE_COLUMNS, userId, solveIds),
  ]);
  const [[user], processed, sessions, solves] = results.map((result) => result.results) as [
    { sync_revision: number; expired: number }[],
    { mutation_id: string; outcome: string }[],
    SessionRow[],
    SolveRow[],
  ];
  if (!user) throw new Error("the user no longer exists");
  if (user.expired) throw cursorExpiredError();
  return {
    revision: user.sync_revision,
    state: {
      processed: new Map(processed.map((row) => [row.mutation_id, JSON.parse(row.outcome) as Outcome])),
      sessions: new Map(sessions.map((row) => [row.id, row])),
      solves: new Map(solves.map((row) => [row.id, row])),
    },
  };
}

/** Statements that persist `result`. Their number depends on its size in bytes, not on the number of rows. */
function writeResult(
  db: D1Database, userId: string, deviceId: string, result: SyncResult, now: string,
): D1PreparedStatement[] {
  return [
    // Sessions first: solves have a foreign key to them.
    ...upsertRows(db, "cube_sessions", SESSION_COLUMNS, userId, result.sessions),
    ...upsertRows(db, "solves", SOLVE_COLUMNS, userId, result.solves),
    ...jsonChunks(result.changes).map((chunk) =>
      db.prepare(
        `INSERT INTO change_log (user_id, entity_type, entity_id, operation, version, payload, created_at)
         SELECT ?1, value ->> 'entity_type', value ->> 'entity_id', value ->> 'operation', value ->> 'version',
                value ->> 'payload', ?2
         FROM json_each(?3) ORDER BY key`,
      ).bind(userId, now, chunk)),
    ...jsonChunks(result.newOutcomes).map((chunk) =>
      db.prepare(
        `INSERT INTO processed_mutations (user_id, device_id, mutation_id, outcome, created_at)
         SELECT ?1, ?2, value ->> 'mutation_id', value, ?3 FROM json_each(?4)`,
      ).bind(userId, deviceId, now, chunk)),
  ];
}

type EntityTable = "cube_sessions" | "solves";

function selectByIds(
  db: D1Database, table: EntityTable, columns: readonly string[], userId: string, ids: Set<string>,
): D1PreparedStatement {
  return db.prepare(
    `SELECT ${columns.join(", ")} FROM ${table} WHERE user_id = ? AND id IN (SELECT value FROM json_each(?))`,
  ).bind(userId, JSON.stringify([...ids]));
}

function upsertRows(
  db: D1Database, table: EntityTable, columns: readonly string[], userId: string, rows: readonly object[],
): D1PreparedStatement[] {
  const values = columns.map((column) => `value ->> '${column}'`).join(", ");
  const updates = columns.filter((column) => column !== "id").map((column) => `${column} = excluded.${column}`);
  // WHERE true keeps SQLite from parsing ON CONFLICT as a join constraint.
  const sql = `INSERT INTO ${table} (user_id, ${columns.join(", ")})
    SELECT ?1, ${values} FROM json_each(?2) WHERE true
    ON CONFLICT (user_id, id) DO UPDATE SET ${updates.join(", ")}`;
  return jsonChunks(rows).map((chunk) => db.prepare(sql).bind(userId, chunk));
}

function selectChanges(db: D1Database, userId: string, cursor: number, limit: number): D1PreparedStatement {
  return db.prepare(
    `SELECT change_id, entity_type, entity_id, operation, version, payload, created_at FROM change_log
     WHERE user_id = ? AND change_id > ? ORDER BY change_id LIMIT ?`,
  ).bind(userId, cursor, limit + 1);
}

/** Cuts the rows to the page limit and, after at least one change, to the byte budget (0 means none). */
function changesPage(
  rows: readonly ChangeRow[], cursor: number, limit: number, maxBytes: number, slim: boolean,
): Omit<SyncResponse, "outcomes"> {
  const changes: Change[] = [];
  let bytes = 0;
  for (const row of rows.slice(0, limit)) {
    const payload = slim && row.operation === "delete" ? slimDelete(row) : row.payload;
    bytes += byteLength(payload) + CHANGE_ENVELOPE_BYTES;
    if (maxBytes > 0 && bytes > maxBytes && changes.length > 0) break;
    changes.push({
      cursor: row.change_id,
      entity: row.entity_type,
      entity_id: row.entity_id,
      operation: row.operation,
      version: row.version,
      data: JSON.parse(payload),
      changed_at: formatTimestamp(row.created_at),
    });
  }
  return { changes, next_cursor: changes.at(-1)?.cursor ?? cursor, has_more: changes.length < rows.length };
}

function slimDelete(row: ChangeRow): string {
  const { deleted_at = null } = JSON.parse(row.payload) as { deleted_at?: string };
  return JSON.stringify({ id: row.entity_id, version: row.version, deleted_at });
}

function activityCutoff(config: Config, now: number): string {
  return timestampFromMillis(now - config.inactiveDeviceWindow);
}
