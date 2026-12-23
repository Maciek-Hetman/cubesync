import { describe, expect, it } from "vitest";
import { sync as runSync, type SyncRequest } from "../src/sync/service.ts";
import { timestampFromMillis } from "../src/time.ts";
import { api, config, createUser, type TestUser } from "./helpers.ts";
import {
  changeLog, interceptBatches, deletion, rows, seedChanges, sessionUpsert, setDevice, solveUpsert, sync, testDevice,
  type TestDevice, type TestMutation,
} from "./sync-helpers.ts";

function syncRequest(device: TestDevice, mutations: TestMutation[], cursor = 0): SyncRequest {
  return {
    device, cursor, limit: 0,
    mutations: mutations.map((m) => ({
      id: m.id, entity: m.entity, entityId: m.entity_id, operation: m.operation, baseVersion: m.base_version, data: m.data,
    })),
  };
}

/** Checks that the log holds every version of every entity exactly once and ends at the stored state. */
async function expectConsistentLog(user: TestUser): Promise<void> {
  const latest = new Map<string, number>();
  for (const { entity_id: id, version } of await changeLog(user)) {
    expect(version).toBe((latest.get(id) ?? 0) + 1);
    latest.set(id, version);
  }
  const stored = await rows(
    "SELECT id, version FROM cube_sessions WHERE user_id = ?1 UNION ALL SELECT id, version FROM solves WHERE user_id = ?1",
    user.id,
  );
  expect(new Map(stored.map((row) => [row.id, row.version]))).toEqual(latest);
}

describe("concurrent syncs of one user", () => {
  it("never lose or duplicate independent writes", async () => {
    const user = await createUser();
    const batches = Array.from({ length: 12 }, () => {
      const session = sessionUpsert();
      return [session, solveUpsert(undefined, 0, { session_id: session.entity_id })];
    });
    const bodies = await Promise.all(batches.map((mutations) => sync(user, testDevice(), { mutations })));
    for (const body of bodies) expect(body.outcomes.map((o: any) => o.status)).toEqual(["accepted", "accepted"]);
    expect((await changeLog(user)).map((row) => row.entity_id).toSorted())
      .toEqual(batches.flat().map((m) => m.entity_id).toSorted());
    await expectConsistentLog(user);
    expect(await rows("SELECT sync_revision FROM users WHERE id = ?", user.id)).toEqual([{ sync_revision: 12 }]);
  });

  it("accept exactly one creator of a contended entity", async () => {
    const user = await createUser();
    const id = crypto.randomUUID();
    const bodies = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      sync(user, testDevice(), { mutations: [sessionUpsert(id, 0, { name: `writer ${i}` })] })));
    const outcomes = bodies.map((body) => body.outcomes[0]);
    const winner = outcomes.findIndex((outcome) => outcome.status === "accepted");
    expect(outcomes.filter((outcome) => outcome.status === "accepted")).toHaveLength(1);
    for (const outcome of outcomes.filter((o) => o.status !== "accepted")) {
      expect(outcome).toMatchObject({ status: "conflict", version: 1, current: { name: `writer ${winner}` } });
    }
    await expectConsistentLog(user);
  });

  it("apply a request that is sent several times at once only once", async () => {
    const user = await createUser();
    const device = testDevice();
    const mutations = [sessionUpsert(), solveUpsert()];
    const bodies = await Promise.all(Array.from({ length: 8 }, () => sync(user, device, { mutations })));
    for (const body of bodies) expect(body.outcomes).toEqual(bodies[0].outcomes);
    expect(await changeLog(user)).toHaveLength(2);
  });

  it("count every increment when writers retry on conflict", async () => {
    const user = await createUser();
    const session = sessionUpsert(undefined, 0, { name: "0" });
    await sync(user, testDevice(), { mutations: [session] });
    await Promise.all(Array.from({ length: 5 }, async () => {
      const device = testDevice();
      let [version, count] = [1, 0];
      for (let done = 0; done < 3;) {
        const mutation = sessionUpsert(session.entity_id, version, { name: String(count + 1) });
        const [outcome] = (await sync(user, device, { mutations: [mutation] })).outcomes;
        version = outcome.version;
        count = outcome.status === "accepted" ? count + 1 : Number(outcome.current.name);
        if (outcome.status === "accepted") done++;
      }
    }));
    expect(await rows("SELECT name, version FROM cube_sessions WHERE user_id = ?", user.id))
      .toEqual([{ name: "15", version: 16 }]);
    await expectConsistentLog(user);
  });

  it("do not make pulls or other users fail, and pulls leave the revision alone", async () => {
    const [user, other] = [await createUser(), await createUser()];
    await Promise.all([
      ...Array.from({ length: 5 }, () => sync(user, testDevice(), { mutations: [sessionUpsert()] })),
      ...Array.from({ length: 5 }, () => sync(other, testDevice(), { mutations: [sessionUpsert()] })),
      ...Array.from({ length: 10 }, () => sync(user, testDevice())),
    ]);
    expect(await changeLog(user)).toHaveLength(5);
    expect(await changeLog(other)).toHaveLength(5);
    expect(await rows("SELECT sync_revision FROM users WHERE id = ?", user.id)).toEqual([{ sync_revision: 5 }]);
  });
});

describe("races between the read and the write batch", () => {
  it("re-decides against the state another device just wrote", async () => {
    const user = await createUser();
    const session = sessionUpsert();
    await sync(user, testDevice(), { mutations: [session] });
    const db = interceptBatches(async (batch) => {
      if (batch === 2) {
        await sync(user, testDevice(), { mutations: [sessionUpsert(session.entity_id, 1, { name: "faster" })] });
      }
    });
    const slower = sessionUpsert(session.entity_id, 1, { name: "slower" });
    const { outcomes } = await runSync(db, config, user.id, syncRequest(testDevice(), [slower]), false);
    expect(outcomes[0]).toMatchObject({ status: "conflict", version: 2, current: { name: "faster" } });
    expect(await changeLog(user)).toHaveLength(2);
  });

  it("gives up after a bounded number of attempts without writing anything", async () => {
    const user = await createUser();
    let batches = 0;
    const db = interceptBatches(async (batch) => {
      batches = batch;
      await rows("UPDATE users SET sync_revision = sync_revision + 1 WHERE id = ?", user.id);
    });
    await expect(runSync(db, config, user.id, syncRequest(testDevice(), [sessionUpsert()]), false))
      .rejects.toThrow("sync gave up after 8 conflicting attempts");
    expect(batches).toBe(16);
    expect(await changeLog(user)).toEqual([]);
    expect(await rows("SELECT * FROM devices WHERE user_id = ?", user.id)).toEqual([]);
  });

  it("fails instead of retrying when the account is deleted in between", async () => {
    const user = await createUser();
    let batches = 0;
    const db = interceptBatches(async (batch) => {
      batches = batch;
      if (batch === 2) await rows("DELETE FROM users WHERE id = ?", user.id);
    });
    await expect(runSync(db, config, user.id, syncRequest(testDevice(), [sessionUpsert()]), false))
      .rejects.toThrow("the user no longer exists");
    expect(batches).toBe(3);
    expect(await rows("SELECT * FROM cube_sessions WHERE user_id = ?", user.id)).toEqual([]);
  });

  it.each<[string, TestMutation[], number]>([
    ["pull", [], 1],
    ["push", [sessionUpsert()], 2],
  ])("reports an expired cursor when retention prunes just before the %s commits", async (_name, mutations, commit) => {
    const user = await createUser();
    const device = testDevice();
    const ids = await seedChanges(user, 3);
    await setDevice(user, device, ids[0]!, timestampFromMillis(Date.now()));
    let batches = 0;
    const db = interceptBatches(async (batch) => {
      batches = batch;
      if (batch === commit) await rows("DELETE FROM change_log WHERE user_id = ? AND change_id < ?", user.id, ids[2]);
    });
    await expect(runSync(db, config, user.id, syncRequest(device, mutations, ids[1]), false))
      .rejects.toMatchObject({ status: 409, code: "cursor_expired" });
    // A push reads again to tell an expired cursor from a concurrent push.
    expect(batches).toBe(mutations.length > 0 ? 3 : 1);
    expect(await rows("SELECT last_ack_cursor FROM devices WHERE user_id = ?", user.id))
      .toEqual([{ last_ack_cursor: ids[0] }]);
    expect(await rows("SELECT * FROM cube_sessions WHERE user_id = ?", user.id)).toEqual([]);
  });

  it("does not retry other database errors", async () => {
    const user = await createUser();
    let batches = 0;
    const db = interceptBatches(async (batch) => {
      batches = batch;
      if (batch === 2) throw new Error("connection lost");
    });
    await expect(runSync(db, config, user.id, syncRequest(testDevice(), [sessionUpsert()]), false))
      .rejects.toThrow("connection lost");
    expect(batches).toBe(2);
  });
});

describe("large batches", () => {
  /** Runs a push and returns the number of SQL statements it sent. */
  async function countStatements(user: TestUser, mutations: TestMutation[]): Promise<number> {
    let statements = 0;
    const db = interceptBatches(async (_batch, batchStatements) => {
      statements += batchStatements.length;
    });
    const { outcomes } = await runSync(db, config, user.id, syncRequest(testDevice(), mutations), false);
    expect(outcomes.every((outcome) => outcome.status === "accepted")).toBe(true);
    return statements;
  }

  it("use the same number of statements for 2 and 500 mutations", async () => {
    const batch = (count: number) => Array.from({ length: count / 2 }, () => [sessionUpsert(), solveUpsert()]).flat();
    const small = await countStatements(await createUser(), batch(2));
    expect(await countStatements(await createUser(), batch(500))).toBe(small);
  });

  it("write 500 mutations with 4 KB scrambles near the body limit in order", async () => {
    const user = await createUser();
    const device = testDevice();
    const filler = "R U' F2 ".repeat(475);
    const mutations = Array.from({ length: 500 }, (_, i) =>
      solveUpsert(undefined, 0, { scramble: `${i}:${filler}`, duration_ms: i }));
    const body = JSON.stringify({ device, mutations });
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(2_000_000);
    const first = await api("POST", "/v1/sync", { token: user.token, body });
    expect(first.status).toBe(200);
    expect(first.body.outcomes).toEqual(mutations.map((m) => ({ mutation_id: m.id, status: "accepted", version: 1 })));

    const changes = [...first.body.changes];
    for (let page = first.body; page.has_more;) {
      page = await sync(user, device, { cursor: page.next_cursor });
      changes.push(...page.changes);
    }
    const expected = mutations.toSorted((a, b) => (a.entity_id < b.entity_id ? -1 : 1));
    expect(changes.map((change) => change.entity_id)).toEqual(expected.map((m) => m.entity_id));
    expect(changes.map((change) => change.data.scramble)).toEqual(expected.map((m) => (m.data as any).scramble));

    const retry = await api("POST", "/v1/sync", { token: user.token, body });
    expect(retry.body.outcomes).toEqual(first.body.outcomes);
    expect(await changeLog(user)).toHaveLength(500);

    const deletions = mutations.map((m) => deletion("solve", m.entity_id, 1));
    const deleted = await sync(user, device, { cursor: changes.at(-1).cursor, mutations: deletions });
    expect(deleted.outcomes.every((o: any) => o.status === "accepted" && o.version === 2)).toBe(true);
    await expectConsistentLog(user);
  });

  it("write scrambles that grow most when escaped", async () => {
    const user = await createUser();
    const scramble = `"\\`.repeat(2048);
    const mutations = Array.from({ length: 200 }, () => solveUpsert(undefined, 0, { scramble }));
    await sync(user, testDevice(), { mutations });
    const [stored] = await rows(
      `SELECT count(*) AS n FROM solves s JOIN change_log c ON c.user_id = s.user_id AND c.entity_id = s.id
       WHERE s.user_id = ?1 AND s.scramble = ?2 AND c.payload ->> 'scramble' = ?2`,
      user.id, scramble,
    );
    expect(stored!.n).toBe(200);
  });

  it("return 500 conflicts with full entities", async () => {
    const user = await createUser();
    const mutations = Array.from({ length: 480 }, () => solveUpsert(undefined, 0, { scramble: "x".repeat(4000) }));
    await sync(user, testDevice(), { mutations });
    const body = await sync(user, testDevice(), { mutations: mutations.map((m) => ({ ...m, data: solveUpsert(m.entity_id).data })) });
    expect(body.outcomes.every((o: any) => o.status === "conflict" && o.current.scramble.length === 4000)).toBe(true);
  });
});
