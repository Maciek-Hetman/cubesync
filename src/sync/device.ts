import { ApiError, type JSONObject, object, string, uuid } from "../http.ts";
import { millisFromTimestamp, timestampFromMillis } from "../time.ts";

/** How far `last_seen_at` may lag behind, so that polling without news does not write. */
const LAST_SEEN_PRECISION_MS = 3_600_000;

export interface Device {
  id: string;
  name: string;
  platform: string;
}

export function decodeDevice(body: JSONObject): Device {
  const device = object(body.device, ["id", "name", "platform"]);
  return { id: uuid(device, "id"), name: string(device, "name"), platform: string(device, "platform") };
}

/** SQLite text functions stop at U+0000, and the API never accepted it. */
export function rejectNulCharacters(device: Device): void {
  if (device.name.includes("\0") || device.platform.includes("\0")) {
    throw new ApiError(400, "invalid_device", "device metadata is invalid");
  }
}

/** Registers the device as active. `ackCursor` is what it has durably applied; the stored value never moves back. */
export function upsertDevice(
  db: D1Database, userId: string, device: Device, ackCursor: number, now: string,
): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO devices (user_id, id, name, platform, first_seen_at, last_seen_at, last_ack_cursor)
     VALUES (?1, ?2, ?3, ?4, ?5, ?5, ?6)
     ON CONFLICT (user_id, id) DO UPDATE SET
       name = excluded.name,
       platform = excluded.platform,
       last_seen_at = excluded.last_seen_at,
       last_ack_cursor = max(last_ack_cursor, excluded.last_ack_cursor)
     WHERE excluded.last_ack_cursor > last_ack_cursor OR last_seen_at <= ?7
       OR excluded.name <> name OR excluded.platform <> platform`,
  ).bind(
    userId, device.id, device.name, device.platform, now, ackCursor,
    timestampFromMillis(millisFromTimestamp(now) - LAST_SEEN_PRECISION_MS),
  );
}
