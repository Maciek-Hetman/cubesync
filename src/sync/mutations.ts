// The in-memory half of a sync: decides the outcome of every mutation against
// the state read from the database, without touching the database itself.

import {
  boolean, byteLength, DecodeError, integer, type JSONObject, object, optionalTimestamp, optionalUUID, string, uuid,
} from "../http.ts";
import { formatTimestamp, ZERO_TIME } from "../time.ts";
import { ZERO_UUID } from "../uuid.ts";
import { type SessionRow, sessionToJSON, type SolveRow, solveToJSON } from "./models.ts";

const MAX_NAME_BYTES = 120;
const MAX_SCRAMBLE_BYTES = 4096;
const MAX_SOLVE_DURATION_MS = 24 * 60 * 60 * 1000;
const EVENTS = ["2x2", "3x3", "4x4", "5x5", "megaminx", "pyraminx", "square1"];
const TIMING_DEVICES = ["keyboard", "external_timer", "smart_cube"];

export interface Mutation {
  id: string;
  entity: string;
  entityId: string;
  operation: string;
  baseVersion: number;
  /** Undecoded: problems in it reject the mutation, not the request. */
  data: unknown;
}

/** Undefined fields are left out of the JSON. */
export interface Outcome {
  mutation_id: string;
  status: "accepted" | "rejected" | "conflict";
  version?: number;
  code?: string;
  message?: string;
  current?: object;
}

/** What a mutation asks for, once everything that does not depend on stored state has been checked. */
type Action =
  | { type: "reject"; code: string; message: string }
  | { type: "delete"; entity: "session" | "solve" }
  | { type: "upsert"; entity: "session"; row: SessionRow }
  | { type: "upsert"; entity: "solve"; row: SolveRow };

export interface PlannedMutation extends Mutation {
  action: Action;
}

/** A row to append to change_log. */
export interface NewChange {
  entity_type: "session" | "solve";
  entity_id: string;
  operation: "upsert" | "delete";
  version: number;
  payload: string;
}

/** The stored state that a request's mutations depend on. */
export interface SyncState {
  /** Outcomes already recorded for this device, by mutation id. */
  processed: Map<string, Outcome>;
  sessions: Map<string, SessionRow>;
  solves: Map<string, SolveRow>;
}

export interface SyncResult {
  /** In request order. */
  outcomes: Outcome[];
  /** The outcomes that are not replays. */
  newOutcomes: Outcome[];
  sessions: SessionRow[];
  solves: SolveRow[];
  changes: NewChange[];
}

export function planMutation(mutation: Mutation): PlannedMutation {
  return { ...mutation, action: planAction(mutation) };
}

function planAction(mutation: Mutation): Action {
  const { entity, operation } = mutation;
  if (entity !== "session" && entity !== "solve") {
    return reject("invalid_entity", "entity must be session or solve");
  }
  if (mutation.entityId === ZERO_UUID) return reject("invalid_entity_id", "entity id is required");
  if (mutation.baseVersion < 0) return reject("invalid_version", "base_version cannot be negative");
  if (operation === "delete") return { type: "delete", entity };
  if (operation !== "upsert") return reject("invalid_operation", "operation must be upsert or delete");

  try {
    if (mutation.data === undefined) throw new DecodeError("data is required");
    const data = object(mutation.data);
    if (entity === "session") {
      const row = decodeSession(data);
      const problem = sessionProblem(row, mutation.entityId);
      return problem ? reject("invalid_session", problem) : { type: "upsert", entity, row };
    }
    const row = decodeSolve(data);
    const problem = solveProblem(row, mutation.entityId);
    return problem ? reject("invalid_solve", problem) : { type: "upsert", entity, row };
  } catch (error) {
    if (error instanceof DecodeError) return reject(`invalid_${entity}`, `${entity} data is invalid`);
    throw error;
  }
}

function reject(code: string, message: string): Action {
  return { type: "reject", code, message };
}

// Clients may echo version, updated_at and deleted_at. They must be well-formed,
// but applyMutations replaces their values.

function decodeSession(data: JSONObject): SessionRow {
  return {
    id: uuid(data, "id"),
    name: storableText(data, "name"),
    event: string(data, "event"),
    kind: string(data, "kind"),
    started_at: optionalTimestamp(data, "started_at") ?? ZERO_TIME,
    ended_at: optionalTimestamp(data, "ended_at"),
    archived: boolean(data, "archived") ? 1 : 0,
    version: integer(data, "version"),
    updated_at: optionalTimestamp(data, "updated_at") ?? ZERO_TIME,
    deleted_at: optionalTimestamp(data, "deleted_at"),
  };
}

function decodeSolve(data: JSONObject): SolveRow {
  return {
    id: uuid(data, "id"),
    session_id: optionalUUID(data, "session_id"),
    duration_ms: integer(data, "duration_ms"),
    penalty: string(data, "penalty"),
    solved_at: optionalTimestamp(data, "solved_at") ?? ZERO_TIME,
    scramble: storableText(data, "scramble"),
    event: string(data, "event"),
    timing_device: string(data, "timing_device") || "keyboard",
    version: integer(data, "version"),
    updated_at: optionalTimestamp(data, "updated_at") ?? ZERO_TIME,
    deleted_at: optionalTimestamp(data, "deleted_at"),
  };
}

/** SQLite text functions stop at U+0000, and the API never accepted it. */
function storableText(data: JSONObject, key: string): string {
  const value = string(data, key);
  if (value.includes("\0")) throw new DecodeError(`${key} contains U+0000`);
  return value;
}

function sessionProblem(session: SessionRow, expectedId: string): string | null {
  if (session.id !== expectedId) return "data.id must match entity_id";
  if (byteLength(session.name) > MAX_NAME_BYTES) return "name is too long";
  if (!isSupportedEvent(session.event)) return "event is not supported";
  if (session.kind !== "manual" && session.kind !== "automatic") return "kind must be manual or automatic";
  if (session.started_at === ZERO_TIME) return "started_at is required";
  if (session.ended_at !== null && session.ended_at < session.started_at) return "ended_at cannot be before started_at";
  return null;
}

function solveProblem(solve: SolveRow, expectedId: string): string | null {
  if (solve.id !== expectedId) return "data.id must match entity_id";
  if (solve.duration_ms < 0 || solve.duration_ms > MAX_SOLVE_DURATION_MS) {
    return "duration_ms is outside the supported range";
  }
  if (!["none", "plus_two", "dnf"].includes(solve.penalty)) return "penalty must be none, plus_two, or dnf";
  if (solve.solved_at === ZERO_TIME) return "solved_at is required";
  if (byteLength(solve.scramble) > MAX_SCRAMBLE_BYTES) return "scramble is too long";
  if (!isSupportedEvent(solve.event)) return "event is not supported";
  if (!TIMING_DEVICES.includes(solve.timing_device)) {
    return "timing_device must be keyboard, external_timer, or smart_cube";
  }
  return null;
}

function isSupportedEvent(event: string): boolean {
  return EVENTS.includes(event.toLowerCase());
}

interface Table<Row> {
  entity: "session" | "solve";
  rows: Map<string, Row>;
  changed: Set<string>;
  toJSON: (row: Row) => object;
}

/**
 * Applies mutations to `state`, which is updated in place so that later
 * mutations of a request see the effect of earlier ones. Sessions go before
 * solves, so a solve can reference a session created by the same request.
 */
export function applyMutations(
  mutations: readonly PlannedMutation[], state: SyncState, now: string, slimConflicts: boolean,
): SyncResult {
  const sessions: Table<SessionRow> = {
    entity: "session", rows: state.sessions, changed: new Set(), toJSON: sessionToJSON,
  };
  const solves: Table<SolveRow> = { entity: "solve", rows: state.solves, changed: new Set(), toJSON: solveToJSON };
  const changes: NewChange[] = [];

  /** Writes `input`, or deletes the entity when it is null. */
  function applyTo<Row extends SessionRow | SolveRow>(
    table: Table<Row>, { id, entityId, baseVersion }: Mutation, input: Row | null,
  ): Outcome {
    const { entity, rows, changed, toJSON } = table;
    const current = rows.get(entityId);
    if (current && current.version !== baseVersion) {
      const { version } = current;
      const shown = slimConflicts
        ? { id: entityId, version, updated_at: formatTimestamp(current.updated_at) }
        : toJSON(current);
      return { mutation_id: id, status: "conflict", version, current: shown };
    }
    if (!current && (input === null || baseVersion !== 0)) {
      return rejected(id, "not_found", `${entity} does not exist`);
    }
    // Another device already deleted this version: succeed without a new version.
    if (input === null && current && current.deleted_at !== null) return accepted(id, current.version);
    if (input && "session_id" in input && input.session_id !== null && !state.sessions.has(input.session_id)) {
      return rejected(id, "invalid_session", "referenced session does not exist");
    }

    const row: Row = {
      ...(input ?? current!),
      version: baseVersion + 1,
      updated_at: now,
      deleted_at: input === null ? now : null,
    };
    rows.set(entityId, row);
    changed.add(entityId);
    changes.push({
      entity_type: entity,
      entity_id: entityId,
      operation: input === null ? "delete" : "upsert",
      version: row.version,
      payload: JSON.stringify(toJSON(row)),
    });
    return accepted(id, row.version);
  }

  function apply(mutation: PlannedMutation): Outcome {
    const { action } = mutation;
    if (action.type === "reject") return rejected(mutation.id, action.code, action.message);
    if (action.entity === "session") return applyTo(sessions, mutation, action.type === "upsert" ? action.row : null);
    return applyTo(solves, mutation, action.type === "upsert" ? action.row : null);
  }

  const outcomes = new Map(state.processed);
  const newOutcomes: Outcome[] = [];
  for (const mutation of mutations.toSorted(compareMutations)) {
    if (outcomes.has(mutation.id)) continue;
    const outcome = apply(mutation);
    outcomes.set(mutation.id, outcome);
    newOutcomes.push(outcome);
  }
  return {
    outcomes: mutations.map((mutation) => outcomes.get(mutation.id)!),
    newOutcomes,
    sessions: [...sessions.changed].map((id) => state.sessions.get(id)!),
    solves: [...solves.changed].map((id) => state.solves.get(id)!),
    changes,
  };
}

function compareMutations(a: Mutation, b: Mutation): number {
  const rank = entityRank(a.entity) - entityRank(b.entity);
  if (rank !== 0 || a.entityId === b.entityId) return rank;
  return a.entityId < b.entityId ? -1 : 1;
}

function entityRank(entity: string): number {
  return entity === "session" ? 0 : entity === "solve" ? 1 : 2;
}

function accepted(id: string, version: number): Outcome {
  return { mutation_id: id, status: "accepted", version };
}

function rejected(id: string, code: string, message: string): Outcome {
  return { mutation_id: id, status: "rejected", code, message };
}
