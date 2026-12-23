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
    // Changes that every active device has acknowledged. Two things keep the
    // cursor-expiry check in service.ts sound: the change at the lowest
    // acknowledged cursor stays, and each user's changes go oldest first, so the
    // oldest one left marks where the gap ends even between two chunks.
    db.prepare(
      `DELETE FROM change_log WHERE change_id IN (
         SELECT c.change_id FROM users u CROSS JOIN change_log c
         WHERE c.user_id = u.id AND c.change_id < (
           SELECT min(last_ack_cursor) FROM devices WHERE user_id = u.id AND last_seen_at > ?
         )
         ORDER BY u.id, c.change_id LIMIT ?
       )`,
    ).bind(activeSince, CHUNK_ROWS),
    // Outcomes too old to be replayed, of users whose active devices all have acknowledged something.
    // The unary plus keeps SQLite on the created_at index.
    db.prepare(
      `DELETE FROM processed_mutations WHERE (user_id, device_id, mutation_id) IN (
         SELECT user_id, device_id, mutation_id FROM processed_mutations
         WHERE created_at < ?1 AND +user_id IN (
           SELECT user_id FROM devices WHERE last_seen_at > ?1 GROUP BY user_id HAVING min(last_ack_cursor) > 0
         )
         LIMIT ?2
       )`,
    ).bind(activeSince, CHUNK_ROWS),
    ...["refresh_tokens", "one_time_tokens"].map((table) =>
      db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE expires_at < ? LIMIT ?)`)
        .bind(tokensExpiredBefore, CHUNK_ROWS)),
  ];

  const results = await Promise.allSettled(steps.map(deleteInChunks));
  const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (failures.length > 0) throw new AggregateError(failures, `retention failed: ${failures.join("; ")}`);
}

/** Repeats a DELETE that is limited to CHUNK_ROWS until nothing is left. */
async function deleteInChunks(statement: D1PreparedStatement): Promise<void> {
  for (let chunk = 0; chunk < MAX_CHUNKS; chunk++) {
    const { meta } = await statement.run();
    if (meta.changes < CHUNK_ROWS) return;
  }
}
