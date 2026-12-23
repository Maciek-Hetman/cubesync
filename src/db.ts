// D1 has no interactive transactions: db.batch() is the only atomic unit. Code
// that must read, decide, and then write puts a guard first in its write batch.

/**
 * A statement that aborts the enclosing batch unless `condition` holds. A NULL
 * condition, such as a comparison with a row that is gone, does not hold.
 * Detect the abort with isGuardFailure and re-read before retrying.
 */
export function guard(db: D1Database, condition: string, ...params: unknown[]): D1PreparedStatement {
  return db.prepare(`INSERT INTO tx_guard (ok) SELECT 0 WHERE (${condition}) IS NOT TRUE`).bind(...params);
}

export function isGuardFailure(error: unknown): boolean {
  return error instanceof Error && error.message.includes("tx_guard_failed");
}

/** Reports a UNIQUE or PRIMARY KEY violation, optionally only on `column` ("table.column"). */
export function isUniqueViolation(error: unknown, column = ""): boolean {
  return error instanceof Error && error.message.includes(`UNIQUE constraint failed: ${column}`);
}

// In UTF-16 code units, which take at most three UTF-8 bytes each.
const MAX_CHUNK_LENGTH = 500_000;

/**
 * Serializes rows as JSON arrays for `json_each(?)`, split so that every bound
 * value stays below D1's 2 MB limit. One statement can then write any number
 * of rows without hitting the 100-parameter limit.
 */
export function jsonChunks(rows: readonly unknown[]): string[] {
  const chunks: string[] = [];
  let parts: string[] = [];
  let length = 0;
  for (const row of rows) {
    const json = JSON.stringify(row);
    if (parts.length > 0 && length + json.length > MAX_CHUNK_LENGTH) {
      chunks.push(`[${parts.join(",")}]`);
      parts = [];
      length = 0;
    }
    parts.push(json);
    length += json.length + 1;
  }
  if (parts.length > 0) chunks.push(`[${parts.join(",")}]`);
  return chunks;
}
