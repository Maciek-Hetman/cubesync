import type { Config } from "../config.ts";
import { ApiError, byteLength } from "../http.ts";
import { timestampFromMillis } from "../time.ts";
import { ZERO_UUID } from "../uuid.ts";
import { type Device, rejectNulCharacters, upsertDevice } from "./device.ts";
import {
  SESSION_COLUMNS, type SessionJSON, type SessionRow, sessionToJSON, SOLVE_COLUMNS, type SolveJSON, type SolveRow,
  solveToJSON,
} from "./models.ts";

const DEFAULT_PAGE_SIZE = 500;
const MAX_PAGE_SIZE = 2000;

/** Estimated size of the envelope around each entity in the response. */
const ENTITY_ENVELOPE_BYTES = 120;

export interface SnapshotRequest {
  device: Device;
  /** Change-log watermark: 0 on the first page, then the cursor of the previous response. */
  cursor: number;
  /** Zero UUID on the first page of each entity. */
  afterId: string;
  entity: string;
  pageSize: number;
}

export interface SnapshotResponse {
  sessions?: SessionJSON[];
  solves?: SolveJSON[];
  cursor: number;
  has_more: boolean;
  /** Undefined once the bootstrap is complete. */
  next_entity?: "session" | "solve";
  next_after_id: string;
}

/**
 * Returns one page of the current state for a new or fully resyncing device.
 * The cursor stays at its value from the first page, so /v1/sync later delivers
 * the changes that landed while the snapshot was being downloaded.
 */
export async function snapshot(
  db: D1Database, config: Config, userId: string, request: SnapshotRequest,
): Promise<SnapshotResponse> {
  const { device, afterId } = request;
  if (device.id === ZERO_UUID) throw new ApiError(400, "invalid_device", "device.id is required");
  const entity = request.entity || "session";
  if (entity !== "session" && entity !== "solve") {
    throw new ApiError(400, "invalid_entity", 'entity must be "session" or "solve"');
  }
  rejectNulCharacters(device);
  const pageSize = request.pageSize > 0 && request.pageSize <= MAX_PAGE_SIZE ? request.pageSize : DEFAULT_PAGE_SIZE;

  const [table, columns] = entity === "session" ? ["cube_sessions", SESSION_COLUMNS] : ["solves", SOLVE_COLUMNS];
  const [, latest, page] = await db.batch([
    upsertDevice(db, userId, device, 0, timestampFromMillis(Date.now())),
    db.prepare("SELECT coalesce(max(change_id), 0) AS cursor FROM change_log WHERE user_id = ?").bind(userId),
    db.prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE user_id = ? AND id > ? ORDER BY id LIMIT ?`)
      .bind(userId, afterId, pageSize + 1),
  ]);
  const isFirstPage = entity === "session" && afterId === ZERO_UUID;
  const cursor = isFirstPage && request.cursor <= 0
    ? (latest!.results as { cursor: number }[])[0]!.cursor
    : request.cursor;

  const rows = page!.results;
  const maxBytes = config.maxSyncResponseBytes;
  if (entity === "session") {
    const sessions = trimToPage((rows as SessionRow[]).map(sessionToJSON), pageSize, maxBytes);
    const hasMore = sessions.length < rows.length;
    return {
      sessions: sessions.length > 0 ? sessions : undefined,
      cursor,
      has_more: hasMore,
      next_entity: hasMore ? "session" : "solve",
      next_after_id: hasMore ? sessions.at(-1)!.id : ZERO_UUID,
    };
  }
  const solves = trimToPage((rows as SolveRow[]).map(solveToJSON), pageSize, maxBytes);
  const hasMore = solves.length < rows.length;
  return {
    solves: solves.length > 0 ? solves : undefined,
    cursor,
    has_more: hasMore,
    next_entity: hasMore ? "solve" : undefined,
    next_after_id: hasMore ? solves.at(-1)!.id : ZERO_UUID,
  };
}

/** Cuts the entities to the page size and, after at least one, to the byte budget (0 means none). */
function trimToPage<T>(entities: T[], pageSize: number, maxBytes: number): T[] {
  const page = entities.slice(0, pageSize);
  if (maxBytes === 0) return page;
  let bytes = 0;
  const end = page.findIndex((entity, i) => {
    bytes += byteLength(JSON.stringify(entity)) + ENTITY_ENVELOPE_BYTES;
    return bytes > maxBytes && i > 0;
  });
  return end === -1 ? page : page.slice(0, end);
}
