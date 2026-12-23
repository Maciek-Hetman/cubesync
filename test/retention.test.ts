import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runRetention } from "../src/sync/retention.ts";
import { timestampFromMillis } from "../src/time.ts";
import { config, createUser, type TestUser } from "./helpers.ts";
import { changeLog, rawSync, rows, seedChanges, sessionUpsert, setDevice, sync, testDevice } from "./sync-helpers.ts";

const DAY = 24 * 3_600_000;
const now = Date.now();
const daysAgo = (days: number) => timestampFromMillis(now - days * DAY);

async function remaining(user: TestUser): Promise<number[]> {
  return (await changeLog(user)).map((row) => row.change_id);
}

async function insertToken(table: string, user: TestUser, expiresAt: string): Promise<string> {
  const id = crypto.randomUUID();
  const [column, value] = table === "refresh_tokens" ? ["family_id", id] : ["kind", "verify_email"];
  await env.DB.prepare(
    `INSERT INTO ${table} (id, user_id, ${column}, token_hash, expires_at, created_at) VALUES (?1, ?2, ?3, ?1, ?4, ?4)`,
  ).bind(id, user.id, value, expiresAt).run();
  return id;
}

type Run = () => Promise<D1Result>;

/** A database that hands every run of the change_log DELETE to `intercept`. */
function interceptChangePruning(intercept: (run: Run) => Promise<D1Result>): D1Database {
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement => new Proxy(statement, {
    get(target, property) {
      if (property === "bind") return (...params: unknown[]) => wrap(target.bind(...params));
      return property === "run" ? () => intercept(() => target.run()) : Reflect.get(target, property);
    },
  });
  return new Proxy(env.DB, {
    get(target, property) {
      if (property !== "prepare") return Reflect.get(target, property);
      return (sql: string) => {
        const statement = target.prepare(sql);
        return sql.startsWith("DELETE FROM change_log") ? wrap(statement) : statement;
      };
    },
  });
}

describe("change log", () => {
  it("is pruned below the lowest cursor acknowledged by an active device", async () => {
    const [user, untouched] = [await createUser(), await createUser()];
    const ids = await seedChanges(user, 6);
    const otherIds = await seedChanges(untouched, 3);
    await setDevice(user, testDevice(), ids[4]!, daysAgo(1));
    await setDevice(user, testDevice(), ids[2]!, daysAgo(89));
    await setDevice(user, testDevice(), ids[0]!, daysAgo(91));
    await runRetention(env.DB, config, now);
    expect(await remaining(user)).toEqual(ids.slice(2));
    expect(await remaining(untouched)).toEqual(otherIds);
    await runRetention(env.DB, config, now);
    expect(await remaining(user)).toEqual(ids.slice(2));
  });

  it("is kept while a device has not acknowledged anything or none is active", async () => {
    const [fresh, idle] = [await createUser(), await createUser()];
    const freshIds = await seedChanges(fresh, 3);
    const idleIds = await seedChanges(idle, 3);
    await setDevice(fresh, testDevice(), freshIds[2]!, daysAgo(1));
    await setDevice(fresh, testDevice(), 0, daysAgo(1));
    await setDevice(idle, testDevice(), idleIds[2]!, daysAgo(91));
    await runRetention(env.DB, config, now);
    expect(await remaining(fresh)).toEqual(freshIds);
    expect(await remaining(idle)).toEqual(idleIds);
  });

  it("is pruned in chunks that read only the rows they delete", async () => {
    const [heavy, bystander] = [await createUser(), await createUser()];
    const ids = await seedChanges(heavy, 12_001);
    await seedChanges(bystander, 20_000);
    await setDevice(heavy, testDevice(), ids.at(-1)!, daysAgo(1));
    const results: D1Meta[] = [];
    await runRetention(interceptChangePruning(async (run) => {
      const result = await run();
      results.push(result.meta);
      return result;
    }), config, now);
    expect(await remaining(heavy)).toEqual([ids.at(-1)]);
    expect(await remaining(bystander)).toHaveLength(20_000);
    expect(results.map((meta) => meta.changes)).toEqual([5000, 5000, 2000]);
    // About four per deleted row: two index entries, the row and the temporary id list.
    for (const meta of results) expect(meta.rows_read).toBeLessThan(5 * meta.changes);
  });

  it("expires cursors before it deletes, so a partial prune leaves no hidden gap", async () => {
    const user = await createUser();
    const ids = await seedChanges(user, 5_010);
    await setDevice(user, testDevice(), ids.at(-1)!, daysAgo(1));
    let chunks = 0;
    const db = interceptChangePruning(async (run) => {
      if (++chunks > 1) throw new Error("interrupted");
      return run();
    });
    await expect(runRetention(db, config, now)).rejects.toThrow("interrupted");
    expect(await remaining(user)).toHaveLength(10);
    // A device that returns with an old cursor lowers the minimum again, but not the mark.
    await setDevice(user, testDevice(), ids[5_005]!, daysAgo(0));
    for (let run = 0; run < 2; run++) {
      for (const cursor of [0, ids[4_999], ids[5_005], ids[5_008]]) {
        expect((await rawSync(user, testDevice(), { cursor })).status).toBe(409);
      }
      expect((await rawSync(user, testDevice(), { cursor: ids[5_009] })).body.changes).toEqual([]);
      await runRetention(env.DB, config, now);
    }
    expect(await remaining(user)).toEqual([ids[5_009]]);
  });

  it("expires exactly the cursors it pruned past, for devices of any age", async () => {
    const user = await createUser();
    const [active, away] = [testDevice(), testDevice()];
    let cursor = 0;
    const cursors = [];
    for (let i = 0; i < 4; i++) {
      cursor = (await sync(user, active, { cursor, mutations: [sessionUpsert()] })).next_cursor;
      cursors.push(cursor);
    }
    await sync(user, active, { cursor: cursors[2] });
    await setDevice(user, away, cursors[0]!, daysAgo(120));
    await runRetention(env.DB, config, now);
    expect(await remaining(user)).toEqual(cursors.slice(2));
    for (const [i, status] of [409, 409, 200, 200].entries()) {
      expect((await rawSync(user, away, { cursor: cursors[i] })).status).toBe(status);
    }
  });
});

describe("processed mutations", () => {
  it("are pruned after the inactivity window for users whose active devices acknowledged something", async () => {
    const [eligible, unacknowledged, idle] = [await createUser(), await createUser(), await createUser()];
    const users = [eligible, unacknowledged, idle];
    for (const user of users) {
      const device = testDevice();
      const old = sessionUpsert();
      const { next_cursor: cursor } = await sync(user, device, { mutations: [old] });
      await sync(user, device, { cursor, mutations: [sessionUpsert()] });
      await rows("UPDATE processed_mutations SET created_at = ? WHERE mutation_id = ?", daysAgo(91), old.id);
    }
    await rows("UPDATE devices SET last_ack_cursor = 0 WHERE user_id = ?", unacknowledged.id);
    await rows("UPDATE devices SET last_seen_at = ? WHERE user_id = ?", daysAgo(91), idle.id);
    await runRetention(env.DB, config, now);
    const counts = await Promise.all(users.map((user) =>
      rows("SELECT count(*) AS n FROM processed_mutations WHERE user_id = ?", user.id)));
    expect(counts.map(([row]) => row!.n)).toEqual([1, 2, 2]);
  });
});

describe.each(["refresh_tokens", "one_time_tokens"])("%s", (table) => {
  it("are deleted a week after they expire", async () => {
    const user = await createUser();
    await insertToken(table, user, daysAgo(7.01));
    const recent = await insertToken(table, user, daysAgo(6.99));
    const live = await insertToken(table, user, daysAgo(-1));
    await runRetention(env.DB, config, now);
    const left = await rows(`SELECT id FROM ${table} WHERE user_id = ?`, user.id);
    expect(left.map((row) => row.id).toSorted()).toEqual([recent, live].toSorted());
  });
});

describe("failures", () => {
  it("of one step do not stop the others but reject the run", async () => {
    const user = await createUser();
    const ids = await seedChanges(user, 3);
    await setDevice(user, testDevice(), ids[2]!, daysAgo(1));
    await insertToken("one_time_tokens", user, daysAgo(8));
    await insertToken("refresh_tokens", user, daysAgo(8));
    await env.DB.exec(
      "CREATE TRIGGER refuse BEFORE DELETE ON refresh_tokens BEGIN SELECT RAISE(ABORT, 'refused by test'); END",
    );
    try {
      await expect(runRetention(env.DB, config, now)).rejects.toThrow(/retention failed: .*refused by test/);
    } finally {
      await env.DB.exec("DROP TRIGGER refuse");
    }
    expect(await remaining(user)).toEqual([ids[2]]);
    expect(await rows("SELECT * FROM one_time_tokens WHERE user_id = ?", user.id)).toEqual([]);
    expect(await rows("SELECT * FROM refresh_tokens WHERE user_id = ?", user.id)).toHaveLength(1);
  });
});
