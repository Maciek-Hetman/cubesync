import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runRetention } from "../src/sync/retention.ts";
import { sync as runSync } from "../src/sync/service.ts";
import { timestampFromMillis } from "../src/time.ts";
import { api, config, createUser } from "./helpers.ts";
import {
  changeLog, deletion, interceptBatches, rawSync, rows, seedChanges, sessionUpsert, setDevice, solveUpsert, sync,
  testDevice, type TestMutation, ZERO,
} from "./sync-helpers.ts";

const DAY = 24 * 3_600_000;
const daysAgo = (days: number) => timestampFromMillis(Date.now() - days * DAY);

describe("request validation", () => {
  it("requires a verified user", async () => {
    expect((await api("POST", "/v1/sync", { body: {} })).status).toBe(401);
    const { token } = await createUser({ verified: false });
    expect((await api("POST", "/v1/sync", { token, body: {} })).body.error.code).toBe("email_not_verified");
  });

  const device = testDevice();
  const duplicate = sessionUpsert();
  it.each<[string, unknown, string, string]>([
    ["no device", {}, "invalid_device", "device.id is required"],
    ["negative cursor before a missing device", { cursor: -1 }, "invalid_cursor", "cursor cannot be negative"],
    ["long name in UTF-8 bytes", { device: { ...device, name: "é".repeat(61) } }, "invalid_device", "device metadata is too long"],
    ["long platform", { device: { ...device, platform: "p".repeat(41) } }, "invalid_device", "device metadata is too long"],
    ["U+0000 in the name", { device: { ...device, name: "a\0b" } }, "invalid_device", "device metadata is invalid"],
    ["U+0000 in the platform", { device: { ...device, platform: "\0" } }, "invalid_device", "device metadata is invalid"],
    [
      "too many mutations", { device, mutations: Array.from({ length: 501 }, () => sessionUpsert()) },
      "too_many_mutations", "at most 500 mutations are allowed",
    ],
    ["a null mutation", { device, mutations: [null] }, "invalid_mutation_id", "every mutation id must be a non-zero UUID"],
    [
      "duplicate mutation ids", { device, mutations: [duplicate, { ...duplicate, id: duplicate.id.toUpperCase() }] },
      "duplicate_mutation_id", "mutation ids must be unique within a request",
    ],
    ["an unknown field", { device, extra: 1 }, "invalid_json", "request body is invalid"],
    ["an unknown device field", { device: { ...device, extra: 1 } }, "invalid_json", "request body is invalid"],
    ["an unknown mutation field", { device, mutations: [{ ...duplicate, extra: 1 }] }, "invalid_json", "request body is invalid"],
    ["a malformed UUID", { device: { id: "x" } }, "invalid_json", "request body is invalid"],
    ["a fractional cursor", { device, cursor: 1.5 }, "invalid_json", "request body is invalid"],
    ["an empty body", "", "invalid_json", "request body is invalid"],
  ])("rejects %s", async (_name, body, code, message) => {
    const user = await createUser();
    const result = await api("POST", "/v1/sync", { token: user.token, body });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: { code, message } });
    expect(await rows("SELECT * FROM devices WHERE user_id = ?", user.id)).toEqual([]);
  });

  it("accepts a 120-byte name, uppercase ids and null mutations", async () => {
    const user = await createUser();
    const name = "é".repeat(60);
    const body = { device: { id: device.id.toUpperCase(), name, platform: "ios" }, mutations: null };
    const result = await api("POST", "/v1/sync", { token: user.token, body });
    expect(result.body).toEqual({ outcomes: [], changes: [], next_cursor: 0, has_more: false });
    expect(await rows("SELECT id, name, platform FROM devices WHERE user_id = ?", user.id))
      .toEqual([{ id: device.id, name, platform: "ios" }]);
  });

  it("fails with a 500 for a deleted account and leaves nothing behind", async () => {
    const user = await createUser();
    await rows("DELETE FROM users WHERE id = ?", user.id);
    for (const mutations of [[], [sessionUpsert()]]) {
      const result = await rawSync(user, device, { mutations });
      expect(result.status).toBe(500);
      expect(result.body.error).toEqual({ code: "internal_error", message: "synchronization could not be completed" });
    }
    expect(await rows("SELECT * FROM cube_sessions WHERE user_id = ?", user.id)).toEqual([]);
  });
});

describe("mutations", () => {
  it("returns outcomes in request order and changes with the full entities", async () => {
    const user = await createUser();
    const session = sessionUpsert(undefined, 0, { ended_at: "2026-08-23T19:00:00.5+02:00", archived: true });
    const solve = solveUpsert(undefined, 0, { session_id: session.entity_id.toUpperCase(), timing_device: undefined });
    const loose = solveUpsert(undefined, 0, { scramble: "", penalty: "dnf", event: "MegaMinx" });
    const body = await sync(user, testDevice(), { mutations: [solve, session] });
    expect(body.outcomes).toEqual([
      { mutation_id: solve.id, status: "accepted", version: 1 },
      { mutation_id: session.id, status: "accepted", version: 1 },
    ]);
    const updatedAt = body.changes[0].changed_at;
    expect(updatedAt).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d*[1-9])?Z$/);
    const envelope = { cursor: expect.any(Number), operation: "upsert", version: 1, changed_at: updatedAt };
    expect(body.changes).toEqual([
      {
        ...envelope, entity: "session", entity_id: session.entity_id,
        data: {
          id: session.entity_id, name: "Practice", event: "3x3", kind: "manual", started_at: "2026-08-23T16:00:00Z",
          ended_at: "2026-08-23T17:00:00.5Z", archived: true, version: 1, updated_at: updatedAt,
        },
      },
      {
        ...envelope, entity: "solve", entity_id: solve.entity_id,
        data: {
          id: solve.entity_id, session_id: session.entity_id, duration_ms: 12_345, penalty: "none",
          solved_at: "2026-08-23T16:00:01Z", scramble: "R U R' U'", event: "3x3", timing_device: "keyboard",
          version: 1, updated_at: updatedAt,
        },
      },
    ]);
    expect(body.next_cursor).toBe(body.changes[1].cursor);
    expect(body.has_more).toBe(false);

    const second = await sync(user, testDevice(), { cursor: body.next_cursor, mutations: [loose] });
    expect(second.changes[0].data).toMatchObject({ scramble: "", penalty: "dnf", event: "MegaMinx" });
    expect(second.changes[0].data).not.toHaveProperty("session_id");
  });

  it.each<[string, Partial<TestMutation>, string, string]>([
    ["an unknown entity", { entity: "Session", operation: "x" }, "invalid_entity", "entity must be session or solve"],
    ["a zero entity id", { entity_id: ZERO }, "invalid_entity_id", "entity id is required"],
    ["a negative version", { base_version: -1, operation: "x" }, "invalid_version", "base_version cannot be negative"],
    ["an unknown operation", { operation: "patch" }, "invalid_operation", "operation must be upsert or delete"],
    ["missing data", { data: undefined }, "invalid_session", "session data is invalid"],
    ["null data", { data: null }, "invalid_session", "data.id must match entity_id"],
    ["non-object data", { data: [] }, "invalid_session", "session data is invalid"],
    ["an update of nothing", { base_version: 3 }, "not_found", "session does not exist"],
    ["a delete of nothing", { operation: "delete" }, "not_found", "session does not exist"],
  ])("rejects %s without failing the request", async (_name, overrides, code, message) => {
    const user = await createUser();
    const bad = { ...sessionUpsert(), ...overrides };
    const good = sessionUpsert();
    const body = await sync(user, testDevice(), { mutations: [bad, good] });
    expect(body.outcomes).toEqual([
      { mutation_id: bad.id, status: "rejected", code, message },
      { mutation_id: good.id, status: "accepted", version: 1 },
    ]);
    expect(body.changes).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["another id", { id: crypto.randomUUID() }, "data.id must match entity_id"],
    ["a name over 120 bytes", { name: "é".repeat(61) }, "name is too long"],
    ["U+0000 in the name", { name: "a\0b" }, "session data is invalid"],
    ["an unknown event", { event: "7x7" }, "event is not supported"],
    ["an unknown kind", { kind: "server-managed" }, "kind must be manual or automatic"],
    ["no start", { started_at: null }, "started_at is required"],
    ["the zero start", { started_at: "0001-01-01T00:00:00Z" }, "started_at is required"],
    ["a malformed start", { started_at: "yesterday" }, "session data is invalid"],
    ["an end before the start", { ended_at: "2026-08-23T15:59:59.999999Z" }, "ended_at cannot be before started_at"],
    ["a non-boolean archived", { archived: 1 }, "session data is invalid"],
    ["a malformed echoed version", { version: "1" }, "session data is invalid"],
    ["a malformed echoed updated_at", { updated_at: "x" }, "session data is invalid"],
  ])("rejects a session with %s", async (_name, data, message) => {
    const mutation = sessionUpsert(undefined, 0, data);
    const body = await sync(await createUser(), testDevice(), { mutations: [mutation] });
    expect(body.outcomes).toEqual([{ mutation_id: mutation.id, status: "rejected", code: "invalid_session", message }]);
    expect(body.changes).toEqual([]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["another id", { id: crypto.randomUUID() }, "data.id must match entity_id"],
    ["a negative duration", { duration_ms: -1 }, "duration_ms is outside the supported range"],
    ["a duration over a day", { duration_ms: 86_400_001 }, "duration_ms is outside the supported range"],
    ["a fractional duration", { duration_ms: 1.5 }, "solve data is invalid"],
    ["an unknown penalty", { penalty: "+2" }, "penalty must be none, plus_two, or dnf"],
    ["no solve time", { solved_at: null }, "solved_at is required"],
    ["a scramble over 4096 bytes", { scramble: "é".repeat(2049) }, "scramble is too long"],
    ["U+0000 in the scramble", { scramble: "R\0" }, "solve data is invalid"],
    ["an unknown event", { event: "" }, "event is not supported"],
    ["an unknown timing device", { timing_device: "stackmat" }, "timing_device must be keyboard, external_timer, or smart_cube"],
    ["a malformed session id", { session_id: "x" }, "solve data is invalid"],
  ])("rejects a solve with %s", async (_name, data, message) => {
    const mutation = solveUpsert(undefined, 0, data);
    const body = await sync(await createUser(), testDevice(), { mutations: [mutation] });
    expect(body.outcomes).toEqual([{ mutation_id: mutation.id, status: "rejected", code: "invalid_solve", message }]);
    expect(body.changes).toEqual([]);
  });

  it("accepts Square-1 sessions and solves", async () => {
    const session = sessionUpsert(undefined, 0, { event: "square1" });
    const data = { event: "square1", scramble: "(-2, 3) / (5, 2) / (-3, 0) /", session_id: session.entity_id };
    const solve = solveUpsert(undefined, 0, data);
    const body = await sync(await createUser(), testDevice(), { mutations: [session, solve] });
    expect(body.outcomes).toEqual([
      { mutation_id: session.id, status: "accepted", version: 1 },
      { mutation_id: solve.id, status: "accepted", version: 1 },
    ]);
    expect(body.changes[0].data).toMatchObject({ event: "square1" });
    expect(body.changes[1].data).toMatchObject(data);
  });

  it("accepts unknown fields and ignores echoed server fields", async () => {
    const mutation = solveUpsert(undefined, 0, {
      duration_ms: 86_400_000, scramble: "é".repeat(2048), timing_device: "smart_cube", future_field: { a: 1 },
      version: 41, updated_at: "2020-01-01T00:00:00Z", deleted_at: "2020-01-01T00:00:00Z",
    });
    const body = await sync(await createUser(), testDevice(), { mutations: [mutation] });
    expect(body.changes[0].data).toMatchObject({ version: 1, scramble: "é".repeat(2048), timing_device: "smart_cube" });
    expect(body.changes[0].data.updated_at).toBe(body.changes[0].changed_at);
    expect(body.changes[0].data).not.toHaveProperty("deleted_at");
    expect(body.changes[0].data).not.toHaveProperty("future_field");
  });

  it("stores text that is special in JSON or SQL unchanged", async () => {
    const user = await createUser();
    const scramble = `R' "U" \\ \u0001\u001f\u2028 <b>&amp; '; DROP TABLE solves; -- 😀 \n\t \\u0000`;
    const mutation = solveUpsert(undefined, 0, { scramble });
    const body = await sync(user, testDevice(), { mutations: [mutation] });
    expect(body.changes[0].data.scramble).toBe(scramble);
    expect((await rows("SELECT scramble FROM solves WHERE user_id = ?", user.id))[0]!.scramble).toBe(scramble);
    const conflict = await sync(user, testDevice(), { mutations: [solveUpsert(mutation.entity_id)] });
    expect(conflict.outcomes[0].current.scramble).toBe(scramble);
  });

  it("updates, conflicts, deletes and resurrects across two devices", async () => {
    const user = await createUser();
    const [a, b] = [testDevice(), testDevice()];
    const { entity_id: id, ...create } = solveUpsert();
    const first = await sync(user, a, { mutations: [{ entity_id: id, ...create }] });
    expect((await sync(user, b)).changes).toEqual(first.changes);

    const updated = await sync(user, a, {
      cursor: first.next_cursor, mutations: [solveUpsert(id, 1, { penalty: "plus_two" })],
    });
    expect(updated.outcomes[0].version).toBe(2);
    const current = updated.changes[0].data;
    expect(current).toMatchObject({ penalty: "plus_two", version: 2 });

    const stale = solveUpsert(id, 1, { penalty: "dnf" });
    const conflicted = await sync(user, b, { cursor: first.next_cursor, mutations: [stale] });
    expect(conflicted.outcomes).toEqual([{ mutation_id: stale.id, status: "conflict", version: 2, current }]);
    expect(conflicted.changes).toEqual(updated.changes);

    const deleted = await sync(user, a, { cursor: updated.next_cursor, mutations: [deletion("solve", id, 2)] });
    expect(deleted.outcomes[0]).toMatchObject({ status: "accepted", version: 3 });
    expect(deleted.changes).toHaveLength(1);
    expect(deleted.changes[0]).toMatchObject({ operation: "delete", version: 3 });
    const deletedAt = deleted.changes[0].changed_at;
    expect(deleted.changes[0].data).toEqual({ ...current, version: 3, updated_at: deletedAt, deleted_at: deletedAt });

    const again = await sync(user, b, { cursor: deleted.next_cursor, mutations: [deletion("solve", id, 3)] });
    expect(again.outcomes[0]).toMatchObject({ status: "accepted", version: 3 });
    expect(again.changes).toEqual([]);
    const staleDelete = await sync(user, b, { cursor: deleted.next_cursor, mutations: [deletion("solve", id, 2)] });
    expect(staleDelete.outcomes[0]).toMatchObject({ status: "conflict", version: 3, current: { deleted_at: deletedAt } });

    const revived = await sync(user, b, { cursor: deleted.next_cursor, mutations: [solveUpsert(id, 3)] });
    expect(revived.outcomes[0]).toMatchObject({ status: "accepted", version: 4 });
    expect(revived.changes[0]).toMatchObject({ operation: "upsert", version: 4 });
    expect(revived.changes[0].data).not.toHaveProperty("deleted_at");
    expect((await rows("SELECT version, deleted_at FROM solves WHERE user_id = ?", user.id)))
      .toEqual([{ version: 4, deleted_at: null }]);
    expect(await changeLog(user)).toHaveLength(4);
  });

  it("lets mutations of one request build on each other", async () => {
    const user = await createUser();
    const id = crypto.randomUUID();
    const mutations = [
      sessionUpsert(id, 0, { name: "one" }), sessionUpsert(id, 1, { name: "two" }), sessionUpsert(id, 1, { name: "stale" }),
      deletion("session", id, 2), deletion("session", id, 3), sessionUpsert(id, 3, { name: "three" }),
    ];
    const body = await sync(user, testDevice(), { mutations });
    expect(body.outcomes.map((o: any) => [o.status, o.version])).toEqual([
      ["accepted", 1], ["accepted", 2], ["conflict", 2], ["accepted", 3], ["accepted", 3], ["accepted", 4],
    ]);
    expect(body.outcomes[2].current).toMatchObject({ name: "two", version: 2 });
    expect(body.changes.map((c: any) => [c.operation, c.version, c.data.name])).toEqual([
      ["upsert", 1, "one"], ["upsert", 2, "two"], ["delete", 3, "two"], ["upsert", 4, "three"],
    ]);
    expect(await rows("SELECT name, version, deleted_at FROM cube_sessions WHERE user_id = ?", user.id))
      .toEqual([{ name: "three", version: 4, deleted_at: null }]);
  });

  it("applies sessions before solves, each by entity id", async () => {
    const user = await createUser();
    const ids = Array.from({ length: 6 }, () => crypto.randomUUID()).toSorted();
    const [s1, s2, v1, v2, v3, v4] = ids as [string, string, string, string, string, string];
    const mutations = [
      solveUpsert(v4, 0, { session_id: s2 }), solveUpsert(v1), sessionUpsert(s2), solveUpsert(v3), sessionUpsert(s1),
      solveUpsert(v2),
    ];
    const body = await sync(user, testDevice(), { mutations });
    expect(body.changes.map((c: any) => c.entity_id)).toEqual([s1, s2, v1, v2, v3, v4]);
    expect(body.outcomes.map((o: any) => o.mutation_id)).toEqual(mutations.map((m) => m.id));
  });

  describe("solves of a missing session", () => {
    const message = "referenced session does not exist";

    it("are rejected while the rest of the request is applied", async () => {
      const user = await createUser();
      const orphan = solveUpsert(undefined, 0, { session_id: crypto.randomUUID() });
      const zero = solveUpsert(undefined, 0, { session_id: ZERO });
      const good = solveUpsert();
      const body = await sync(user, testDevice(), { mutations: [orphan, zero, good] });
      expect(body.outcomes).toEqual([
        { mutation_id: orphan.id, status: "rejected", code: "invalid_session", message },
        { mutation_id: zero.id, status: "rejected", code: "invalid_session", message },
        { mutation_id: good.id, status: "accepted", version: 1 },
      ]);
      expect(body.changes).toHaveLength(1);
    });

    it("are rejected on update too, but a version conflict is reported first", async () => {
      const user = await createUser();
      const create = solveUpsert();
      const missing = { session_id: crypto.randomUUID() };
      const update = solveUpsert(create.entity_id, 1, missing);
      const stale = solveUpsert(create.entity_id, 7, missing);
      const body = await sync(user, testDevice(), { mutations: [create, update, stale] });
      expect(body.outcomes[1]).toEqual({ mutation_id: update.id, status: "rejected", code: "invalid_session", message });
      expect(body.outcomes[2]).toMatchObject({ status: "conflict", version: 1 });
    });

    it("are rejected when their session was rejected or belongs to another user", async () => {
      const [user, other] = [await createUser(), await createUser()];
      const foreign = sessionUpsert();
      await sync(other, testDevice(), { mutations: [foreign] });
      const invalid = sessionUpsert(undefined, 0, { kind: "x" });
      const body = await sync(user, testDevice(), {
        mutations: [
          invalid, solveUpsert(undefined, 0, { session_id: invalid.entity_id }),
          solveUpsert(undefined, 0, { session_id: foreign.entity_id }),
        ],
      });
      expect(body.outcomes.map((o: any) => o.code)).toEqual(["invalid_session", "invalid_session", "invalid_session"]);
      expect(body.changes).toEqual([]);
    });

    it("but a tombstoned session still counts as existing", async () => {
      const user = await createUser();
      const session = sessionUpsert();
      await sync(user, testDevice(), { mutations: [session] });
      const body = await sync(user, testDevice(), {
        mutations: [
          deletion("session", session.entity_id, 1), solveUpsert(undefined, 0, { session_id: session.entity_id }),
        ],
      });
      expect(body.outcomes.map((o: any) => o.status)).toEqual(["accepted", "accepted"]);
    });
  });

  it("keeps users apart even when they use the same ids", async () => {
    const [user, other] = [await createUser(), await createUser()];
    const device = testDevice();
    const mutation = sessionUpsert();
    await sync(user, device, { mutations: [mutation] });
    expect((await sync(other, device)).changes).toEqual([]);
    const body = await sync(other, device, { mutations: [mutation] });
    expect(body.outcomes[0]).toMatchObject({ status: "accepted", version: 1 });
    expect(body.changes).toHaveLength(1);
  });
});

describe("replays", () => {
  it("return the first outcome verbatim, whatever the retry contains", async () => {
    const user = await createUser();
    const device = testDevice();
    const id = crypto.randomUUID();
    const mutations = [
      sessionUpsert(id), sessionUpsert(id, 5), sessionUpsert(undefined, 2), { ...sessionUpsert(), entity: "x" },
    ];
    const first = await sync(user, device, { mutations });
    expect(first.outcomes.map((o: any) => o.status)).toEqual(["accepted", "conflict", "rejected", "rejected"]);
    await sync(user, device, { mutations: [sessionUpsert(id, 1, { name: "newer" })] });
    const before = await changeLog(user);

    const altered = mutations.map((m) => ({ ...m, base_version: 2, data: { ...(m.data as object), name: "altered" } }));
    // Protocol v2 does not rewrite an outcome recorded under v1.
    const retried = await sync(user, device, { mutations: altered.toReversed(), protocol: "2" });
    expect(retried.outcomes).toEqual(first.outcomes.toReversed());
    expect(await changeLog(user)).toEqual(before);
  });

  it("are recognized per device", async () => {
    const user = await createUser();
    const mutation = sessionUpsert();
    await sync(user, testDevice(), { mutations: [mutation] });
    const body = await sync(user, testDevice(), { mutations: [mutation] });
    expect(body.outcomes[0]).toMatchObject({ status: "conflict", version: 1 });
  });
});

describe("protocol v2", () => {
  it("slims delete and conflict payloads only when negotiated", async () => {
    const user = await createUser();
    const device = testDevice();
    const session = sessionUpsert();
    await sync(user, device, { mutations: [session, deletion("session", session.entity_id, 1)] });
    const conflicting = () => ({ cursor: 0, mutations: [sessionUpsert(session.entity_id, 1)] });

    for (const protocol of ["2", "3", "+2", "02"]) {
      const body = await sync(user, device, { ...conflicting(), protocol });
      const [created, deleted] = body.changes;
      expect(created.data.name).toBe("Practice");
      expect(deleted.data).toEqual({ id: session.entity_id, version: 2, deleted_at: deleted.changed_at });
      expect(body.outcomes[0].current).toEqual({ id: session.entity_id, version: 2, updated_at: deleted.changed_at });
    }
    for (const protocol of [undefined, "1", "0", "-2", "2.0", "two", "1e1"]) {
      const body = await sync(user, device, { ...conflicting(), protocol });
      expect(body.changes[1].data.name).toBe("Practice");
      expect(body.outcomes[0].current.name).toBe("Practice");
    }
  });

  it("reports a null deleted_at when the stored payload has none", async () => {
    const user = await createUser();
    await seedChanges(user, 1);
    await rows("UPDATE change_log SET operation = 'delete' WHERE user_id = ?", user.id);
    const [change] = (await sync(user, testDevice(), { protocol: "2" })).changes;
    expect(change.data).toEqual({ id: change.entity_id, version: 1, deleted_at: null });
  });
});

describe("paging", () => {
  it("pages by limit and preserves the cursor of an empty page", async () => {
    const user = await createUser();
    const device = testDevice();
    const ids = await seedChanges(user, 5);
    const pages = [];
    let page = { next_cursor: 0, has_more: true, changes: [] as any[] };
    while (page.has_more) {
      page = await sync(user, device, { cursor: page.next_cursor, limit: 2 });
      pages.push(page.changes.map((change) => change.cursor));
    }
    expect(pages).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)]);
    expect(await sync(user, device, { cursor: ids[4]! }))
      .toEqual({ outcomes: [], changes: [], next_cursor: ids[4], has_more: false });
    expect(await sync(user, device, { cursor: 0, limit: 5 })).toMatchObject({ has_more: false, next_cursor: ids[4] });
  });

  it("falls back to 1000 changes for a missing or excessive limit", async () => {
    const user = await createUser();
    await seedChanges(user, 1001);
    for (const limit of [undefined, 0, -1, 1001]) {
      const body = await sync(user, testDevice(), { limit });
      expect(body.changes).toHaveLength(1000);
      expect(body.has_more).toBe(true);
    }
  });

  it("stops at the byte budget but always returns one change", async () => {
    const user = await createUser();
    const device = testDevice();
    // The default budget is 524288 bytes: two of these fit, a third does not.
    const large = JSON.stringify({ text: "é".repeat(120_000) });
    const huge = JSON.stringify({ text: "x".repeat(600_000) });
    const ids = [...await seedChanges(user, 3, large), ...await seedChanges(user, 2, huge)];
    const pages = [];
    let page = { next_cursor: 0, has_more: true, changes: [] as any[] };
    while (page.has_more) {
      page = await sync(user, device, { cursor: page.next_cursor });
      pages.push(page.changes.map((change) => change.cursor));
    }
    expect(pages).toEqual([[ids[0], ids[1]], [ids[2]], [ids[3]], [ids[4]]]);
  });
});

describe("devices", () => {
  it("record the request cursor as acknowledged and never move it back", async () => {
    const user = await createUser();
    const device = testDevice();
    const ids = await seedChanges(user, 3);
    const ack = async () => (await rows("SELECT last_ack_cursor FROM devices WHERE user_id = ?", user.id))[0]!.last_ack_cursor;
    await sync(user, device);
    expect(await ack()).toBe(0);
    await sync(user, device, { cursor: ids[1]! });
    expect(await ack()).toBe(ids[1]);
    await sync(user, device, { cursor: 0 });
    expect(await ack()).toBe(ids[1]);
    await sync(user, device, { cursor: ids[2]!, mutations: [sessionUpsert()] });
    expect(await ack()).toBe(ids[2]);
  });

  it("refresh their name and last activity but not their first", async () => {
    const user = await createUser();
    const device = testDevice();
    await setDevice(user, device, 0, daysAgo(30));
    await sync(user, { ...device, name: "Renamed" });
    const [row] = await rows("SELECT * FROM devices WHERE user_id = ?", user.id);
    expect(row).toMatchObject({ name: "Renamed", platform: "test" });
    expect(row!.first_seen_at < daysAgo(29)).toBe(true);
    expect(row!.last_seen_at > daysAgo(1)).toBe(true);
  });

  it("are written at most hourly while a client polls without news", async () => {
    const user = await createUser();
    const device = testDevice();
    const [id] = await seedChanges(user, 1);
    const minutesAgo = (minutes: number) => daysAgo(minutes / (24 * 60));
    const lastSeen = async () => (await rows("SELECT last_seen_at FROM devices WHERE user_id = ?", user.id))[0]!.last_seen_at;
    const recent = minutesAgo(58);
    const seenAfter = async (lastSeenAt: string, polled = device) => {
      await sync(user, device, { cursor: id! });
      await setDevice(user, device, id!, lastSeenAt);
      await sync(user, polled, { cursor: id! });
      return lastSeen();
    };
    expect(await seenAfter(recent)).toBe(recent);
    expect(await seenAfter(minutesAgo(61)) > minutesAgo(5)).toBe(true);
    expect(await seenAfter(recent, { ...device, name: "Renamed" }) > minutesAgo(5)).toBe(true);
    expect(await seenAfter(recent, { ...device, platform: "other" }) > minutesAgo(5)).toBe(true);
    await setDevice(user, device, 0, recent);
    await sync(user, device, { cursor: id! });
    expect(await rows("SELECT last_ack_cursor FROM devices WHERE user_id = ?", user.id)).toEqual([{ last_ack_cursor: id }]);
  });
});

describe("cursor expiry", () => {
  const expired = {
    status: 409,
    body: { error: { code: "cursor_expired", message: "your sync cursor has expired; perform a full resync" } },
  };

  it("rejects cursors with pruned changes after them, 0 included, changing nothing", async () => {
    const user = await createUser();
    const [active, stale] = [testDevice(), testDevice()];
    const ids = await seedChanges(user, 4);
    await setDevice(user, active, ids[2]!, daysAgo(1));
    await setDevice(user, stale, ids[0]!, daysAgo(91));
    expect((await sync(user, testDevice(), { cursor: ids[1]! })).changes).toHaveLength(2);
    await rows("DELETE FROM devices WHERE user_id = ? AND last_ack_cursor = ?", user.id, ids[1]);
    await runRetention(env.DB, config, Date.now());

    const before = await rows("SELECT * FROM devices WHERE user_id = ? ORDER BY id", user.id);
    for (const cursor of [0, ids[0], ids[1]]) {
      for (const mutations of [[], [sessionUpsert()]]) {
        expect(await rawSync(user, { ...stale, name: "Changed" }, { cursor, mutations })).toMatchObject(expired);
      }
    }
    expect(await rows("SELECT * FROM devices WHERE user_id = ? ORDER BY id", user.id)).toEqual(before);
    expect(await changeLog(user)).toHaveLength(2);
    expect(await rows("SELECT sync_revision FROM users WHERE id = ?", user.id)).toEqual([{ sync_revision: 0 }]);

    expect((await sync(user, stale, { cursor: ids[2]! })).changes).toHaveLength(1);
  });

  it("sends a second device that starts at cursor 0 to the snapshot once the log is pruned", async () => {
    const user = await createUser();
    const [phone, tablet] = [testDevice(), testDevice()];
    const first = await sync(user, phone, { mutations: [solveUpsert(), solveUpsert(), solveUpsert()] });
    await sync(user, phone, { cursor: first.next_cursor });
    await runRetention(env.DB, config, Date.now());
    for (const mutations of [[], [solveUpsert()]]) {
      expect(await rawSync(user, tablet, { mutations })).toMatchObject(expired);
    }
    const { body } = await api("POST", "/v1/snapshot", { token: user.token, body: { device: tablet, entity: "solve" } });
    expect(body.solves).toHaveLength(3);
    const bootstrap = await api("POST", "/v1/snapshot", { token: user.token, body: { device: tablet } });
    expect((await sync(user, tablet, { cursor: bootstrap.body.cursor, mutations: [solveUpsert()] })).changes).toHaveLength(1);
  });

  it("notices changes pruned between reading the state and writing", async () => {
    const user = await createUser();
    const ids = await seedChanges(user, 3);
    const device = testDevice();
    const mutation = sessionUpsert();
    const db = interceptBatches(async (batch) => {
      if (batch !== 2) return;
      await setDevice(user, testDevice(), ids[2]!, daysAgo(0));
      await runRetention(env.DB, config, Date.now());
    });
    await expect(runSync(db, config, user.id, {
      device, cursor: ids[0]!, limit: 0,
      mutations: [{
        id: mutation.id, entity: "session", entityId: mutation.entity_id, operation: "upsert", baseVersion: 0,
        data: mutation.data,
      }],
    }, false)).rejects.toMatchObject({ status: 409, code: "cursor_expired" });
    expect(await rows("SELECT id FROM cube_sessions WHERE user_id = ?", user.id)).toEqual([]);
  });

  it("does not expire cursors held back by an active device", async () => {
    const user = await createUser();
    const ids = await seedChanges(user, 4);
    await setDevice(user, testDevice(), ids[3]!, daysAgo(1));
    await setDevice(user, testDevice(), ids[0]!, daysAgo(89));
    expect((await sync(user, testDevice(), { cursor: ids[0]! })).changes).toHaveLength(3);
  });

  it("accepts every genuine cursor when another user's changes are interleaved", async () => {
    const [user, other] = [await createUser(), await createUser()];
    const device = testDevice();
    const watermark = async () =>
      (await api("POST", "/v1/snapshot", { token: user.token, body: { device: testDevice() } })).body.cursor;
    const cursors = [await watermark()];
    expect(cursors).toEqual([0]);
    for (let i = 0; i < 4; i++) {
      await seedChanges(other, 3);
      await sync(user, device, { cursor: cursors.at(-1), mutations: [sessionUpsert()] });
      cursors.push(await watermark());
    }
    for (const [i, cursor] of cursors.entries()) {
      expect((await sync(user, testDevice(), { cursor })).changes).toHaveLength(4 - i);
    }
  });

  it("rejects cursors this database never issued", async () => {
    const user = await createUser();
    const device = testDevice();
    const old = 5_000;
    // Before the account has any change, and when it is the first to push.
    for (const mutations of [[], [solveUpsert(undefined, 7), solveUpsert()]]) {
      expect(await rawSync(user, device, { cursor: old, mutations })).toMatchObject(expired);
    }
    const { next_cursor: cursor } = await sync(user, device, { mutations: [solveUpsert()] });
    expect(await rawSync(user, device, { cursor: old })).toMatchObject(expired);
    expect(await rawSync(user, device, { cursor: cursor + 1 })).toMatchObject(expired);
    expect((await sync(user, device, { cursor })).changes).toEqual([]);
  });

  it("lets a device recover after the database was restored to an earlier time", async () => {
    const user = await createUser();
    const device = testDevice();
    const { next_cursor: restored } = await sync(user, device, { mutations: [solveUpsert()] });
    const { next_cursor: lost } = await sync(user, device, { cursor: restored, mutations: [solveUpsert()] });
    await rows("DELETE FROM change_log WHERE user_id = ? AND change_id > ?", user.id, restored);
    expect(await rawSync(user, device, { cursor: lost })).toMatchObject(expired);
    const { body } = await api("POST", "/v1/snapshot", { token: user.token, body: { device } });
    expect(body.cursor).toBe(restored);
    expect((await sync(user, device, { cursor: restored, mutations: [solveUpsert()] })).changes).toHaveLength(1);
  });
});
