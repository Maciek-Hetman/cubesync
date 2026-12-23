import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { type ApiResult, api, type TestUser } from "./helpers.ts";

export const ZERO = "00000000-0000-0000-0000-000000000000";

export interface TestMutation {
  id: string;
  entity: string;
  entity_id: string;
  operation: string;
  base_version: number;
  data?: unknown;
}

export function testDevice() {
  return { id: crypto.randomUUID() as string, name: "Test device", platform: "test" };
}

export type TestDevice = ReturnType<typeof testDevice>;

export function sessionUpsert(
  entityId: string = crypto.randomUUID(), baseVersion = 0, data: Record<string, unknown> = {},
): TestMutation {
  return {
    id: crypto.randomUUID(), entity: "session", entity_id: entityId, operation: "upsert", base_version: baseVersion,
    data: {
      id: entityId, name: "Practice", event: "3x3", kind: "manual", started_at: "2026-08-23T16:00:00Z",
      archived: false, ...data,
    },
  };
}

export function solveUpsert(
  entityId: string = crypto.randomUUID(), baseVersion = 0, data: Record<string, unknown> = {},
): TestMutation {
  return {
    id: crypto.randomUUID(), entity: "solve", entity_id: entityId, operation: "upsert", base_version: baseVersion,
    data: {
      id: entityId, duration_ms: 12_345, penalty: "none", solved_at: "2026-08-23T16:00:01Z",
      scramble: "R U R' U'", event: "3x3", timing_device: "keyboard", ...data,
    },
  };
}

export function deletion(entity: string, entityId: string, baseVersion: number): TestMutation {
  return { id: crypto.randomUUID(), entity, entity_id: entityId, operation: "delete", base_version: baseVersion };
}

export interface SyncOptions {
  cursor?: number;
  mutations?: TestMutation[];
  limit?: number;
  protocol?: string;
}

export function rawSync(user: TestUser, device: TestDevice, options: SyncOptions = {}): Promise<ApiResult> {
  const { protocol, ...body } = options;
  return api("POST", "/v1/sync", {
    token: user.token,
    body: { device, ...body },
    headers: protocol === undefined ? {} : { "X-Sync-Protocol": protocol },
  });
}

/** Syncs and returns the body, which must be a success. */
export async function sync(user: TestUser, device: TestDevice, options: SyncOptions = {}): Promise<any> {
  const { status, body } = await rawSync(user, device, options);
  expect({ status, error: body.error }).toEqual({ status: 200, error: undefined });
  return body;
}

export async function rows(sql: string, ...params: unknown[]): Promise<Record<string, any>[]> {
  return (await env.DB.prepare(sql).bind(...params).all<Record<string, any>>()).results;
}

export function changeLog(user: TestUser): Promise<Record<string, any>[]> {
  return rows("SELECT * FROM change_log WHERE user_id = ? ORDER BY change_id", user.id);
}

/** A database that calls `before` ahead of every batch, counted from 1, to force a race deterministically. */
export function interceptBatches(
  before: (batchNumber: number, statements: D1PreparedStatement[]) => Promise<void>,
): D1Database {
  let batches = 0;
  return new Proxy(env.DB, {
    get(target, property) {
      if (property === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          await before(++batches, statements);
          return target.batch(statements);
        };
      }
      const value: unknown = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Inserts n change rows for the user directly and returns their ids. */
export async function seedChanges(user: TestUser, count: number, payload = "{}"): Promise<number[]> {
  await env.DB.prepare(
    `INSERT INTO change_log (user_id, entity_type, entity_id, operation, version, payload, created_at)
     WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?2)
     SELECT ?1, 'solve', printf('%08x-0000-4000-8000-000000000000', i), 'upsert', 1, ?3, '2026-01-01T00:00:00.000000Z' FROM n`,
  ).bind(user.id, count, payload).run();
  return (await changeLog(user)).slice(-count).map((row) => row.change_id);
}

export async function setDevice(user: TestUser, device: TestDevice, ackCursor: number, lastSeenAt: string): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO devices (user_id, id, first_seen_at, last_seen_at, last_ack_cursor) VALUES (?1, ?2, ?3, ?3, ?4)
     ON CONFLICT (user_id, id) DO UPDATE SET last_seen_at = ?3, last_ack_cursor = ?4`,
  ).bind(user.id, device.id, lastSeenAt, ackCursor).run();
}
