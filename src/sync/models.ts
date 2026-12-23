import { formatTimestamp } from "../time.ts";

// user_id is not part of the rows because every query is scoped by it.

export const SESSION_COLUMNS: readonly (keyof SessionRow)[] = [
  "id", "name", "event", "kind", "started_at", "ended_at", "archived", "version", "updated_at", "deleted_at",
];

export const SOLVE_COLUMNS: readonly (keyof SolveRow)[] = [
  "id", "session_id", "duration_ms", "penalty", "solved_at", "scramble", "event", "timing_device", "version",
  "updated_at", "deleted_at",
];

/** A row of `cube_sessions`. */
export interface SessionRow {
  id: string;
  name: string;
  event: string;
  kind: string;
  started_at: string;
  ended_at: string | null;
  archived: number;
  version: number;
  updated_at: string;
  deleted_at: string | null;
}

/** A row of `solves`. */
export interface SolveRow {
  id: string;
  session_id: string | null;
  duration_ms: number;
  penalty: string;
  solved_at: string;
  scramble: string;
  event: string;
  timing_device: string;
  version: number;
  updated_at: string;
  deleted_at: string | null;
}

// Fields that are undefined below are left out of the serialized JSON.

export interface SessionJSON {
  id: string;
  name: string;
  event: string;
  kind: string;
  started_at: string;
  ended_at?: string;
  archived: boolean;
  version: number;
  updated_at: string;
  deleted_at?: string;
}

export interface SolveJSON {
  id: string;
  session_id?: string;
  duration_ms: number;
  penalty: string;
  solved_at: string;
  scramble: string;
  event: string;
  timing_device?: string;
  version: number;
  updated_at: string;
  deleted_at?: string;
}

export function sessionToJSON(row: SessionRow): SessionJSON {
  return {
    id: row.id,
    name: row.name,
    event: row.event,
    kind: row.kind,
    started_at: formatTimestamp(row.started_at),
    ended_at: optionalTime(row.ended_at),
    archived: row.archived === 1,
    version: row.version,
    updated_at: formatTimestamp(row.updated_at),
    deleted_at: optionalTime(row.deleted_at),
  };
}

export function solveToJSON(row: SolveRow): SolveJSON {
  return {
    id: row.id,
    session_id: row.session_id ?? undefined,
    duration_ms: row.duration_ms,
    penalty: row.penalty,
    solved_at: formatTimestamp(row.solved_at),
    scramble: row.scramble,
    event: row.event,
    timing_device: row.timing_device || undefined,
    version: row.version,
    updated_at: formatTimestamp(row.updated_at),
    deleted_at: optionalTime(row.deleted_at),
  };
}

function optionalTime(stored: string | null): string | undefined {
  return stored === null ? undefined : formatTimestamp(stored);
}
