import { env } from "cloudflare:workers";
import { config } from "./helpers.ts";

/** What the auth service takes from a request context. */
export const deps = { env, config };

/** Service dependencies that run `action` right before the first write batch: the worst-timed race. */
export function racing(action: () => Promise<unknown>): typeof deps {
  let pending: (() => Promise<unknown>) | null = action;
  const DB = new Proxy(env.DB, {
    get(db, key) {
      if (key === "prepare") return db.prepare.bind(db);
      if (key !== "batch") throw new Error(`unexpected use of DB.${String(key)}`);
      return async (statements: D1PreparedStatement[]) => {
        const run = pending;
        pending = null;
        await run?.();
        return db.batch(statements);
      };
    },
  });
  return { env: { ...env, DB }, config };
}
