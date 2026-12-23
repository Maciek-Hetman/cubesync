import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runRetention } from "../src/sync/retention.ts";
import { timestampFromMillis } from "../src/time.ts";
import { parseUUID } from "../src/uuid.ts";
import { api, config, createUser, type TestUser } from "./helpers.ts";
import {
  deletion, rawSync, rows, sessionUpsert, solveUpsert, testDevice, type TestDevice, type TestMutation, ZERO,
} from "./sync-helpers.ts";

// Drives the API with random requests of several devices and compares every
// response with a deliberately simple model of the protocol.

interface Entity {
  version: number;
  deleted: boolean;
  /** The fields a client controls. */
  data: any;
}

interface LogEntry {
  id: number;
  key: string;
  operation: string;
  version: number;
}

/** A client with its own replica, which must converge to the server state. */
interface Client {
  device: TestDevice;
  cursor: number;
  ack: number;
  /** Seen within the inactivity window. */
  active: boolean;
  registered: boolean;
  replica: Map<string, Entity>;
  sent: TestMutation[];
  outcomes: Map<string, any>;
}

/** Mulberry32, so a failing seed can be replayed. */
function random(seed: number): (max: number) => number {
  return (max) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % max;
  };
}

const keyOf = (entity: string, id: string) => `${entity}:${id}`;

/** The client-controlled part of an entity as returned by the API. */
function clientFields({ version: _v, updated_at: _u, deleted_at: _d, ...data }: any): any {
  return data;
}

class Model {
  readonly entities = new Map<string, Entity>();
  readonly clients: Client[] = [];
  log: LogEntry[] = [];
  pruned = false;
  readonly user: TestUser;
  readonly next: (max: number) => number;
  readonly ids = { session: [] as string[], solve: [] as string[] };

  constructor(user: TestUser, next: (max: number) => number) {
    this.user = user;
    this.next = next;
    for (let i = 0; i < 4; i++) this.addClient();
    // A small pool makes devices collide on the same entities.
    for (let i = 0; i < 5; i++) this.ids.session.push(this.randomId());
    for (let i = 0; i < 12; i++) this.ids.solve.push(this.randomId());
  }

  addClient(): void {
    this.clients.push({
      device: testDevice(), cursor: 0, ack: 0, active: false, registered: false, replica: new Map(), sent: [],
      outcomes: new Map(),
    });
  }

  /** Seeded, because mutations are applied in id order. */
  randomId(): string {
    return parseUUID(Array.from({ length: 32 }, () => this.next(16).toString(16)).join(""))!;
  }

  pick<T>(items: readonly T[]): T {
    return items[this.next(items.length)]!;
  }

  randomMutation(client: Client): TestMutation {
    if (client.sent.length > 0 && this.next(6) === 0) return this.pick(client.sent);
    const entity = this.pick(["session", "solve", "solve"] as const);
    const id = this.pick(this.ids[entity]);
    const known = client.replica.get(keyOf(entity, id))?.version ?? 0;
    const version = Math.max(0, known + this.pick([0, 0, 0, 0, 1, -1]));
    if (this.next(4) === 0) return deletion(entity, id, version);
    if (entity === "session") return sessionUpsert(id, version, { name: `n${this.next(1000)}` });
    const session = this.pick([undefined, this.pick(this.ids.session), crypto.randomUUID()]);
    return solveUpsert(id, version, { duration_ms: this.next(100_000), session_id: session });
  }

  /** Applies one mutation to the model and returns the expected outcome. */
  apply(client: Client, mutation: TestMutation, changes: Omit<LogEntry, "id">[]): any {
    const recorded = client.outcomes.get(mutation.id);
    if (recorded) return recorded;
    const outcome = { mutation_id: mutation.id, ...this.decide(mutation, changes) };
    client.outcomes.set(mutation.id, outcome);
    return outcome;
  }

  private decide(mutation: TestMutation, changes: Omit<LogEntry, "id">[]): object {
    const { entity, entity_id: id, operation, base_version: base } = mutation;
    const data = mutation.data as any;
    const key = keyOf(entity, id);
    const current = this.entities.get(key);
    const isDelete = operation === "delete";
    if (!current && (isDelete || base !== 0)) {
      return { status: "rejected", code: "not_found", message: `${entity} does not exist` };
    }
    if (current && current.version !== base) {
      return { status: "conflict", version: current.version, current: expect.objectContaining({
        ...JSON.parse(JSON.stringify(current.data)), version: current.version,
      }) };
    }
    if (isDelete && current!.deleted) return { status: "accepted", version: base };
    if (!isDelete && data.session_id && !this.entities.has(keyOf("session", data.session_id))) {
      return { status: "rejected", code: "invalid_session", message: "referenced session does not exist" };
    }
    const version = base + 1;
    this.entities.set(key, {
      version, deleted: isDelete, data: isDelete ? current!.data : JSON.parse(JSON.stringify(data)),
    });
    changes.push({ key, operation, version });
    return { status: "accepted", version };
  }

  isExpired(cursor: number): boolean {
    const acks = this.clients.filter((client) => client.registered && client.active).map((client) => client.ack);
    return cursor > 0 && ((acks.length > 0 && cursor < Math.min(...acks)) || cursor < (this.log[0]?.id ?? 0));
  }

  async sync(client: Client, count: number): Promise<void> {
    // Cursor 0 never expires, so a client without a cursor has to start from a snapshot.
    if (client.cursor === 0 && this.pruned) await this.bootstrap(client);
    const mutations = [...new Map(
      Array.from({ length: count }, () => this.randomMutation(client)).map((mutation) => [mutation.id, mutation]),
    ).values()];
    const limit = this.pick([1, 3, 1000]);
    const { status, body } = await rawSync(this.user, client.device, { cursor: client.cursor, mutations, limit });
    if (this.isExpired(client.cursor)) {
      expect(status).toBe(409);
      await this.bootstrap(client);
      return;
    }
    expect({ status, error: body.error }).toEqual({ status: 200, error: undefined });

    const changes: Omit<LogEntry, "id">[] = [];
    const rank = (m: TestMutation) => `${m.entity === "session" ? 0 : 1}${m.entity_id}`;
    const ordered = mutations.toSorted((a, b) => (rank(a) < rank(b) ? -1 : rank(a) > rank(b) ? 1 : 0));
    const outcomes = new Map(ordered.map((mutation) => [mutation.id, this.apply(client, mutation, changes)]));
    expect(body.outcomes).toEqual(mutations.map((mutation) => outcomes.get(mutation.id)));
    // Replays must return exactly what was sent the first time, timestamps included.
    for (const outcome of body.outcomes) client.outcomes.set(outcome.mutation_id, outcome);
    client.sent.push(...mutations);

    const stored = await rows(
      `SELECT change_id AS id, entity_type || ':' || entity_id AS key, operation, version FROM change_log
       WHERE user_id = ? AND change_id > ? ORDER BY change_id`,
      this.user.id, this.log.at(-1)?.id ?? 0,
    );
    expect(stored.map(({ id: _id, ...change }) => change)).toEqual(changes);
    this.log.push(...(stored as LogEntry[]));

    client.registered = client.active = true;
    client.ack = Math.max(client.ack, client.cursor);
    const pending = this.log.filter((entry) => entry.id > client.cursor);
    expect(body.changes.map((change: any) => change.cursor)).toEqual(pending.slice(0, limit).map((entry) => entry.id));
    expect(body.has_more).toBe(pending.length > limit);
    expect(body.next_cursor).toBe(pending.slice(0, limit).at(-1)?.id ?? client.cursor);
    for (const change of body.changes) {
      const key = keyOf(change.entity, change.entity_id);
      // A jump would mean that this client missed a change.
      expect(change.version).toBeLessThanOrEqual((client.replica.get(key)?.version ?? 0) + 1);
      if (change.version > (client.replica.get(key)?.version ?? 0)) {
        client.replica.set(key, {
          version: change.version, deleted: change.operation === "delete", data: clientFields(change.data),
        });
      }
    }
    client.cursor = body.next_cursor;
  }

  async bootstrap(client: Client): Promise<void> {
    client.replica = new Map();
    let request = { cursor: 0, entity: "session", after_id: ZERO };
    while (request.entity) {
      const { status, body } = await api("POST", "/v1/snapshot", {
        token: this.user.token, body: { device: client.device, page_size: 4, ...request },
      });
      expect(status).toBe(200);
      for (const item of body.sessions ?? body.solves ?? []) {
        client.replica.set(keyOf(request.entity, item.id), {
          version: item.version, deleted: item.deleted_at !== undefined, data: clientFields(item),
        });
      }
      request = { cursor: body.cursor, entity: body.next_entity, after_id: body.next_after_id };
    }
    expect(request.cursor).toBe(this.log.at(-1)?.id ?? 0);
    client.cursor = request.cursor;
    client.registered = client.active = true;
  }

  async retire(client: Client): Promise<void> {
    if (!client.registered) return;
    client.active = false;
    await rows(
      "UPDATE devices SET last_seen_at = ? WHERE user_id = ? AND id = ?",
      timestampFromMillis(Date.now() - config.inactiveDeviceWindow - 1000), this.user.id, client.device.id,
    );
  }

  prune(): void {
    const acks = this.clients.filter((client) => client.registered && client.active).map((client) => client.ack);
    if (acks.length === 0) return;
    const kept = this.log.filter((entry) => entry.id >= Math.min(...acks));
    this.pruned ||= kept.length < this.log.length;
    this.log = kept;
  }

  async expectConverged(): Promise<void> {
    for (const client of this.clients) {
      do await this.sync(client, 0);
      while (client.cursor !== (this.log.at(-1)?.id ?? 0));
      expect(client.replica).toEqual(this.entities);
    }
    const stored = await rows("SELECT change_id FROM change_log WHERE user_id = ? ORDER BY change_id", this.user.id);
    expect(stored.map((row) => row.change_id)).toEqual(this.log.map((entry) => entry.id));
  }
}

describe("random traffic", () => {
  it.each([2, 3, 4, 5, 6])("matches the protocol model (seed %i)", async (seed) => {
    const next = random(seed);
    // Two users interleave, so neither sees contiguous change ids.
    const models = [new Model(await createUser(), next), new Model(await createUser(), next)];
    let expirations = 0;
    for (let step = 0; step < 250; step++) {
      const model = models[next(2)]!;
      const client = model.pick(model.clients);
      const action = next(20);
      if (action === 0) {
        await runRetention(env.DB, config, Date.now());
        for (const each of models) each.prune();
      } else if (action <= 2) {
        await model.retire(client);
      } else if (action === 3 && model.clients.length < 7) {
        model.addClient();
      } else if (action === 4) {
        await model.bootstrap(client);
      } else {
        if (model.isExpired(client.cursor)) expirations++;
        await model.sync(client, action < 10 ? 0 : next(8));
      }
    }
    expect(expirations).toBeGreaterThan(0);
    for (const model of models) {
      expect(model.log.length).toBeGreaterThan(0);
      await model.expectConverged();
    }
  });
});
