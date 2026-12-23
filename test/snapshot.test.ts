import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { api, createUser, type TestUser } from "./helpers.ts";
import { deletion, rows, sessionUpsert, solveUpsert, sync, testDevice, ZERO } from "./sync-helpers.ts";

async function snapshot(user: TestUser, body: object): Promise<any> {
  const result = await api("POST", "/v1/snapshot", { token: user.token, body });
  expect({ status: result.status, error: result.body.error }).toEqual({ status: 200, error: undefined });
  return result.body;
}

/** Runs the documented bootstrap loop and returns every page. */
async function bootstrap(user: TestUser, pageSize?: number): Promise<any[]> {
  const pages = [];
  const device = testDevice();
  let request: object | null = { device, page_size: pageSize };
  while (request) {
    const page: any = await snapshot(user, request);
    pages.push(page);
    request = page.next_entity
      ? { device, page_size: pageSize, cursor: page.cursor, entity: page.next_entity, after_id: page.next_after_id }
      : null;
  }
  return pages;
}

describe("snapshot", () => {
  it.each<[string, object, string, string]>([
    ["no device before a bad entity", { entity: "x" }, "invalid_device", "device.id is required"],
    ["a bad entity", { device: testDevice(), entity: "x" }, "invalid_entity", 'entity must be "session" or "solve"'],
    ["U+0000 in the device", { device: { ...testDevice(), name: "\0" } }, "invalid_device", "device metadata is invalid"],
    ["an unknown field", { device: testDevice(), limit: 1 }, "invalid_json", "request body is invalid"],
  ])("rejects %s", async (_name, body, code, message) => {
    const { token } = await createUser();
    const result = await api("POST", "/v1/snapshot", { token, body });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: { code, message } });
  });

  it("requires a verified user", async () => {
    const { token } = await createUser({ verified: false });
    expect((await api("POST", "/v1/snapshot", { token, body: {} })).status).toBe(403);
  });

  it("omits empty lists and the final next_entity but always has next_after_id", async () => {
    const user = await createUser();
    const device = testDevice();
    expect(await snapshot(user, { device }))
      .toEqual({ cursor: 0, has_more: false, next_entity: "solve", next_after_id: ZERO });
    expect(await snapshot(user, { device, entity: "solve" })).toEqual({ cursor: 0, has_more: false, next_after_id: ZERO });
  });

  it("registers the device without acknowledging anything", async () => {
    const user = await createUser();
    const device = { ...testDevice(), name: "n".repeat(500) };
    const { next_cursor: cursor } = await sync(user, testDevice(), { mutations: [sessionUpsert()] });
    await snapshot(user, { device, cursor });
    expect(await rows("SELECT name, last_ack_cursor FROM devices WHERE user_id = ? AND id = ?", user.id, device.id))
      .toEqual([{ name: device.name, last_ack_cursor: 0 }]);
  });

  it("pages through every entity, tombstones included, in id order", async () => {
    const user = await createUser();
    const other = await createUser();
    const device = testDevice();
    const sessions = Array.from({ length: 5 }, () => sessionUpsert());
    const solves = Array.from({ length: 4 }, (_, i) => solveUpsert(undefined, 0, { session_id: sessions[i]!.entity_id }));
    const tombstone = deletion("solve", solves[0]!.entity_id, 1);
    const synced = await sync(user, device, { mutations: [...sessions, ...solves, tombstone] });
    await sync(other, device, { mutations: [sessionUpsert(), solveUpsert()] });

    const latest = new Map(synced.changes.map((change: any) => [change.entity_id, change.data]));
    const expected = (mutations: { entity_id: string }[]) =>
      mutations.map((m) => m.entity_id).toSorted().map((id) => latest.get(id));
    for (const [pageSize, pageCount] of [[2, 5], [5, 2], [undefined, 2], [2001, 2]] as const) {
      const pages = await bootstrap(user, pageSize);
      expect(pages).toHaveLength(pageCount);
      expect(pages.flatMap((page) => page.sessions ?? [])).toEqual(expected(sessions));
      expect(pages.flatMap((page) => page.solves ?? [])).toEqual(expected(solves));
      expect(new Set(pages.map((page) => page.cursor))).toEqual(new Set([synced.next_cursor]));
    }
  });

  it("keeps the watermark of the first page, so later changes arrive by sync", async () => {
    const user = await createUser();
    const [device, writer] = [testDevice(), testDevice()];
    expect((await snapshot(user, { device })).cursor).toBe(0);
    const added = sessionUpsert();
    await sync(user, writer, { mutations: [added] });
    expect((await snapshot(user, { device, entity: "solve", cursor: 0 })).cursor).toBe(0);
    expect((await snapshot(user, { device, entity: "solve", cursor: -5 })).cursor).toBe(-5);
    expect((await sync(user, device, { cursor: 0 })).changes[0].entity_id).toBe(added.entity_id);
  });

  it("splits pages at the byte budget", async () => {
    const user = await createUser();
    // Inserted directly: 4 KB scrambles would need several requests.
    await env.DB.prepare(
      `INSERT INTO solves (user_id, id, duration_ms, penalty, solved_at, scramble, event, updated_at)
       WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
       SELECT ?1, printf('%08x-0000-4000-8000-000000000000', i), 1, 'none', ?2, ?3, '3x3', ?2 FROM n`,
    ).bind(user.id, "2026-01-01T00:00:00.000000Z", "é".repeat(2048)).run();
    const pages = (await bootstrap(user)).slice(1);
    const sizes = pages.map((page) => page.solves.length);
    expect(sizes.reduce((a, b) => a + b)).toBe(300);
    expect(pages).toHaveLength(3);
    for (const [i, page] of pages.entries()) {
      const bytes = page.solves
        .map((solve: object) => new TextEncoder().encode(JSON.stringify(solve)).byteLength + 120)
        .reduce((a: number, b: number) => a + b);
      expect(bytes).toBeLessThanOrEqual(524_288);
      if (i < pages.length - 1) expect(bytes + bytes / page.solves.length).toBeGreaterThan(524_288);
    }
  });

  it("fails with a 500 for a deleted account", async () => {
    const user = await createUser();
    await rows("DELETE FROM users WHERE id = ?", user.id);
    const result = await api("POST", "/v1/snapshot", { token: user.token, body: { device: testDevice() } });
    expect(result.status).toBe(500);
    expect(result.body.error).toEqual({ code: "internal_error", message: "snapshot could not be completed" });
  });
});
