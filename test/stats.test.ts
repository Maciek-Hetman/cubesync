import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { averageOf, DNF } from "../src/sync/stats.ts";
import { api, createUser } from "./helpers.ts";

interface Solve {
  ms: number;
  penalty?: "none" | "plus_two" | "dnf";
  event?: string;
  /** Seconds after a fixed point; the position in the list by default. */
  at?: number;
  deleted?: boolean;
}

async function addSolves(userId: string, solves: Solve[]): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO solves (user_id, id, duration_ms, penalty, solved_at, event, updated_at, deleted_at)
     SELECT ?1, value ->> 'id', value ->> 'ms', value ->> 'penalty', value ->> 'at', value ->> 'event', '', value ->> 'deleted'
     FROM json_each(?2)`,
  ).bind(userId, JSON.stringify(solves.map((solve, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    ms: solve.ms,
    penalty: solve.penalty ?? "none",
    at: new Date(Date.UTC(2026, 1, 1) + (solve.at ?? i) * 1000).toISOString().replace("Z", "000Z"),
    event: solve.event ?? "333",
    deleted: solve.deleted ? "2026-02-02T00:00:00.000000Z" : null,
  })))).run();
}

/** 1000, 2000, ..., n * 1000 with the first `dnfs` times replaced by DNFs. */
function sequence(n: number, dnfs = 0): number[] {
  return Array.from({ length: n }, (_, i) => (i < dnfs ? DNF : (i + 1) * 1000));
}

describe("averageOf", () => {
  it.each([
    ["ao5 trims one on each side", [1000, 1100, 1200, 1300, 1400], 5, 1200],
    ["ao5 trims a single DNF", [1000, 1100, 1200, 1300, DNF], 5, 1200],
    ["ao5 is DNF with two DNFs", [1000, DNF, 1200, 1300, DNF], 5, DNF],
    ["ao5 is DNF when every time is", [DNF, DNF, DNF, DNF, DNF], 5, DNF],
    ["ao5 rounds to the nearest millisecond", [1000, 1001, 1002, 1002, 2000], 5, 1002],
    ["ao12 rounds half up", [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 9], 12, 2],
    ["ao12 trims one on each side", sequence(12), 12, 6500],
    ["ao50 tolerates three DNFs", sequence(50, 3), 50, 28500],
    ["ao50 is DNF with four", sequence(50, 4), 50, DNF],
    ["ao100 trims five on each side", sequence(100), 100, 50500],
    ["ao100 is DNF with six", sequence(100, 6), 100, DNF],
    ["only the first n times count", [1000, 1100, 1200, 1300, 1400, DNF, DNF], 5, 1200],
    ["too few times have no average", [1000, 1100], 5, null],
  ])("%s", (_name, times, n, expected) => expect(averageOf(times, n)).toBe(expected));
});

describe("GET /v1/stats", () => {
  it("returns zeros and no averages without solves", async () => {
    const { token } = await createUser();
    const { status, body } = await api("GET", "/v1/stats", { token });
    expect(status).toBe(200);
    expect(body).toStrictEqual({
      total_count: 0, counted_count: 0, dnf_count: 0, min_ms: 0, max_ms: 0, mean_ms: 0, stddev_ms: 0, total_ms: 0,
      dnf_averages: [],
    });
  });

  it("matches the Go server on a mixed data set", async () => {
    // The same rows were loaded into the Go server's database; these are its answers.
    const user = await createUser();
    await addSolves(user.id, Array.from({ length: 60 }, (_, index) => {
      const i = index + 1;
      return {
        ms: ([10001, 9500, 12003, 11000, 8000, 13000, 14001][i % 7] ?? 0) + i,
        penalty: i % 13 === 0 ? "dnf" : i % 3 === 1 ? "plus_two" : "none",
        at: Math.floor(i / 2),
        deleted: i === 5,
      };
    }));
    const { body } = await api("GET", "/v1/stats", { token: user.token });
    const { mean_ms, stddev_ms, ...exact } = body;
    expect(exact).toStrictEqual({
      total_count: 59, counted_count: 55, dnf_count: 4, min_ms: 8011, max_ms: 16056, total_ms: 639237,
      ao5: 10224, ao12: 11556, dnf_averages: ["ao50"],
    });
    expect(mean_ms).toBeCloseTo(11622.49090909091, 8);
    expect(stddev_ms).toBeCloseTo(2067.981781814665, 8);
  });

  it("averages the latest solves by time, not by insertion", async () => {
    const user = await createUser();
    await addSolves(user.id, [...sequence(5).map((ms, i) => ({ ms, at: 100 + i })), { ms: 900_000, at: 0 }]);
    const { body } = await api("GET", "/v1/stats", { token: user.token });
    expect(body.ao5).toBe(3000);
    expect(body).not.toHaveProperty("ao12");
  });

  it("reports every average from one hundred solves", async () => {
    const user = await createUser();
    await addSolves(user.id, sequence(101).map((ms) => ({ ms })));
    const { body } = await api("GET", "/v1/stats", { token: user.token });
    // The latest solve is the slowest, so each average is the middle of the top n.
    expect(body).toMatchObject({ ao5: 99000, ao12: 95500, ao50: 76500, ao100: 51500, dnf_averages: [] });
  });

  it("handles a history of only DNFs", async () => {
    const user = await createUser();
    await addSolves(user.id, Array.from({ length: 5 }, () => ({ ms: 5000, penalty: "dnf" as const })));
    const { body } = await api("GET", "/v1/stats", { token: user.token });
    expect(body).toStrictEqual({
      total_count: 5, counted_count: 0, dnf_count: 5, min_ms: 0, max_ms: 0, mean_ms: 0, stddev_ms: 0, total_ms: 0,
      dnf_averages: ["ao5"],
    });
  });

  it("survives times whose squares overflow a 64-bit integer", async () => {
    const user = await createUser();
    await addSolves(user.id, [{ ms: 4_000_000_000_000 }, { ms: 8_000_000_000_000 }]);
    const { status, body } = await api("GET", "/v1/stats", { token: user.token });
    expect(status).toBe(200);
    expect(body).toMatchObject({ mean_ms: 6_000_000_000_000, stddev_ms: 2_000_000_000_000 });
  });

  it("filters by event and never mixes users", async () => {
    const [user, other] = [await createUser(), await createUser()];
    await addSolves(user.id, [{ ms: 1000 }, { ms: 3000, event: "222" }]);
    await addSolves(other.id, [{ ms: 9000 }]);
    const total = async (query: string) =>
      (await api("GET", `/v1/stats${query}`, { token: user.token })).body.total_ms;
    expect(await total("")).toBe(4000);
    expect(await total("?event=")).toBe(4000);
    expect(await total("?event=222")).toBe(3000);
    expect(await total("?event=%20222")).toBe(0);
  });

  it("requires a verified user", async () => {
    expect((await api("GET", "/v1/stats")).status).toBe(401);
    const { token } = await createUser({ verified: false });
    expect((await api("GET", "/v1/stats", { token })).status).toBe(403);
  });
});
