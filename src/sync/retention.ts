import type { Config } from "../config.ts";
import { timestampFromMillis } from "../time.ts";

const CHUNK_ROWS = 5000;
/** Bounds one run. Whatever is left is deleted by the next one. */
const MAX_CHUNKS = 10;
const EXPIRED_TOKEN_RETENTION_MS = 7 * 24 * 3_600_000;

/** Deletes data that is no longer needed. Every step runs even when another one fails; then it rejects. */
export async function runRetention(db: D1Database, config: Config, now: number): Promise<void> {
  const activeSince = timestampFromMillis(now - config.inactiveDeviceWindow);
  const tokensExpiredBefore = timestampFromMillis(now - EXPIRED_TOKEN_RETENTION_MS);
  const steps = [
    () => pruneChanges(db, activeSince),
    // Outcomes too old to be replayed, of users whose active devices all have acknowledged something.
    // The unary plus keeps SQLite on the created_at index.
    () => deleteInChunks(db.prepare(
      `DELETE FROM processed_mutations WHERE (user_id, device_id, mutation_id) IN (
         SELECT user_id, device_id, mutation_id FROM processed_mutations
         WHERE created_at < ?1 AND +user_id IN (
           SELECT user_id FROM devices WHERE last_seen_at > ?1 GROUP BY user_id HAVING min(last_ack_cursor) > 0
         )
         LIMIT ?2
       )`,
    ).bind(activeSince, CHUNK_ROWS)),
    ...["refresh_tokens", "one_time_tokens"].map((table) => () => deleteInChunks(
      db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE expires_at < ? LIMIT ?)`)
        .bind(tokensExpiredBefore, CHUNK_ROWS),
    )),
  ];

  const results = await Promise.allSettled(steps.map((step) => step()));
  const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (failures.length > 0) throw new AggregateError(failures, `retention failed: ${failures.join("; ")}`);
}

/**
 * Deletes changes that every active device has acknowledged, except the one at
 * the lowest acknowledged cursor. The mark is set first: from then on the server
 * refuses cursors below it (CURSOR_EXPIRED in service.ts), so the deletion can
 * stop halfway without a client missing a change. The mark never goes back.
 */
async function pruneChanges(db: D1Database, activeSince: string): Promise<void> {
  await db.prepare(
    `UPDATE users SET pruned_before = ack.cursor
     FROM (
       SELECT user_id, min(last_ack_cursor) AS cursor FROM devices WHERE last_seen_at > ? GROUP BY user_id
     ) AS ack
     WHERE users.id = ack.user_id AND ack.cursor > users.pruned_before
       AND EXISTS (SELECT 1 FROM change_log WHERE user_id = ack.user_id AND change_id < ack.cursor)`,
  ).bind(activeSince).run();
  await deleteInChunks(db.prepare(
    `DELETE FROM change_log WHERE change_id IN (
       SELECT c.change_id FROM users u CROSS JOIN change_log c
       WHERE c.user_id = u.id AND c.change_id < u.pruned_before LIMIT ?
     )`,
  ).bind(CHUNK_ROWS));
}

/** Repeats a DELETE that is limited to CHUNK_ROWS until nothing is left. */
async function deleteInChunks(statement: D1PreparedStatement): Promise<void> {
  for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
    const { meta } = await statement.run();
    if (meta.changes < CHUNK_ROWS) return;
  }
}
