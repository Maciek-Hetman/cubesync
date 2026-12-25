import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { issueAccessToken, parseAccessToken, randomToken, tokenHash } from "../src/auth/tokens.ts";
import { loadConfig } from "../src/config.ts";
import { guard, isGuardFailure, isUniqueViolation, jsonChunks } from "../src/db.ts";
import { formatTimestamp, millisFromTimestamp, parseTimestamp, timestampFromMillis } from "../src/time.ts";
import { parseUUID } from "../src/uuid.ts";
import { api, config, createUser } from "./helpers.ts";

describe("timestamps", () => {
  it.each([
    ["2026-08-23T16:00:00Z", "2026-08-23T16:00:00.000000Z"],
    ["2026-08-23T16:00:00.5Z", "2026-08-23T16:00:00.500000Z"],
    ["2026-08-23T16:00:00.123456789Z", "2026-08-23T16:00:00.123456Z"],
    ["2026-08-23T16:00:00.25+02:30", "2026-08-23T13:30:00.250000Z"],
    ["2026-01-01T00:30:00+01:00", "2025-12-31T23:30:00.000000Z"],
    ["0001-01-01T00:00:00Z", "0001-01-01T00:00:00.000000Z"],
    ["9999-12-31T23:59:59Z", "9999-12-31T23:59:59.000000Z"],
  ])("stores %s as %s", (input, stored) => expect(parseTimestamp(input)).toBe(stored));

  it.each([
    "", "2026-08-23", "2026-08-23 16:00:00Z", "2026-08-23t16:00:00z", "2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z",
    "2026-08-23T24:00:00Z", "2026-08-23T16:00:60Z", "2026-08-23T16:00:00", "2026-08-23T16:00:00,5Z",
    "2026-08-23T16:00:00+24:00", "9999-12-31T23:59:59-01:00", "0000-01-01T00:00:00+01:00",
  ])("rejects %j", (input) => expect(parseTimestamp(input)).toBeNull());

  it("formats without trailing fractional zeros", () => {
    expect(formatTimestamp("2026-08-23T16:00:00.000000Z")).toBe("2026-08-23T16:00:00Z");
    expect(formatTimestamp("2026-08-23T16:00:10.120000Z")).toBe("2026-08-23T16:00:10.12Z");
    expect(formatTimestamp("2026-08-23T16:00:00.000001Z")).toBe("2026-08-23T16:00:00.000001Z");
  });

  it("converts to and from milliseconds", () => {
    expect(timestampFromMillis(1_787_500_800_123)).toBe(`${new Date(1_787_500_800_123).toISOString().slice(0, 23)}000Z`);
    expect(millisFromTimestamp(timestampFromMillis(1_787_500_800_123))).toBe(1_787_500_800_123);
  });
});

describe("UUIDs", () => {
  const id = "88b7bcec-31f7-4d95-a4aa-872e9b5ee536";
  it.each([id, id.toUpperCase(), `{${id}}`, `urn:uuid:${id}`, id.replaceAll("-", "")])("accepts %s", (input) =>
    expect(parseUUID(input)).toBe(id));
  it.each(["", "not-a-uuid", `${id}0`, id.slice(1), `{${id}`, id.replace("8", "g")])("rejects %j", (input) =>
    expect(parseUUID(input)).toBeNull());
});

describe("config", () => {
  const production = { APP_ENV: "production", JWT_SECRET: btoa("x".repeat(32)) };

  it("accepts a strong production secret and decodes base64", () => {
    expect(loadConfig(production).jwtSecret).toEqual(new TextEncoder().encode("x".repeat(32)));
  });
  it("parses compound durations", () => {
    const loaded = loadConfig({ ...production, ACCESS_TOKEN_TTL: "1h30m", REFRESH_TOKEN_TTL: "1.5s" });
    expect(loaded.accessTokenTTL).toBe(5_400_000);
    expect(loaded.refreshTokenTTL).toBe(1500);
  });
  it.each([
    ["an unset environment without a secret", {}, "JWT_SECRET must be set"],
    ["an unset secret", { JWT_SECRET: "" }, "JWT_SECRET must be set"],
    ["an unknown environment without a secret", { APP_ENV: "staging", JWT_SECRET: "" }, "JWT_SECRET must be set"],
    ["the development secret", { JWT_SECRET: "development-only-secret-change-me" }, "development default"],
    ["a short secret", { JWT_SECRET: btoa("short") }, "at least 32 bytes"],
    ["one-time link logging", { LOG_ONE_TIME_LINKS: "true" }, "LOG_ONE_TIME_LINKS"],
    ["a malformed duration", { ACCESS_TOKEN_TTL: "15" }, "ACCESS_TOKEN_TTL: invalid duration"],
    ["a zero duration", { ACCESS_TOKEN_TTL: "0s" }, "ACCESS_TOKEN_TTL must be positive"],
    ["a malformed integer", { MAX_SYNC_CHANGES: "1.5" }, "MAX_SYNC_CHANGES: invalid integer"],
    ["a negative integer", { MAX_SYNC_CHANGES: "-1" }, "MAX_SYNC_CHANGES must be positive"],
  ])("rejects %s", (name, overrides, message) => {
    const base = name.startsWith("an unset environment") ? {} : production;
    expect(() => loadConfig({ ...base, ...overrides })).toThrow(message);
  });
});

describe("tokens", () => {
  const user = { userId: crypto.randomUUID(), emailVerified: true, role: "admin" };

  it("round-trips an access token", async () => {
    expect(await parseAccessToken(config, await issueAccessToken(config, user))).toEqual(user);
  });
  it("rejects expired, foreign, tampered and unsigned tokens", async () => {
    const valid = await issueAccessToken(config, user);
    const [header, payload, signature] = valid.split(".") as [string, string, string];
    const forged = btoa(JSON.stringify({ ...JSON.parse(atob(payload)), user_role: "root" })).replace(/=+$/, "");
    const unsigned = btoa('{"alg":"none","typ":"JWT"}').replace(/=+$/, "");
    for (const token of [
      await issueAccessToken(config, user, Date.now() - 3_600_000),
      await issueAccessToken({ ...config, publicURL: "https://evil.example" }, user),
      await issueAccessToken({ ...config, jwtSecret: new Uint8Array(32) }, user),
      await issueAccessToken(config, { ...user, userId: "not-a-uuid" }),
      `${header}.${forged}.${signature}`,
      `${unsigned}.${payload}.`,
      "garbage",
    ]) {
      await expect(parseAccessToken(config, token)).rejects.toThrow();
    }
  });
  it("creates random opaque tokens with a stable hash", async () => {
    const [a, b] = [await randomToken(), await randomToken()];
    expect(a.raw).toMatch(/^[\w-]{43}$/);
    expect(a.raw).not.toBe(b.raw);
    expect(await tokenHash(a.raw)).toBe(a.hash);
    expect(await tokenHash("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("database helpers", () => {
  it("aborts and rolls back the whole batch when a guard fails", async () => {
    const user = await createUser();
    const rename = env.DB.prepare("UPDATE users SET email = 'renamed@example.test' WHERE id = ?").bind(user.id);
    const error = await env.DB.batch([rename, guard(env.DB, "1 = ?", 2)]).catch((reason: unknown) => reason);
    expect(isGuardFailure(error)).toBe(true);
    expect(await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(user.id).first("email")).toBe(user.email);
    await env.DB.batch([guard(env.DB, "1 = ?", 1), rename]);
    expect(await env.DB.prepare("SELECT count(*) AS n FROM tx_guard").first("n")).toBe(0);
  });
  it("treats a guard on a row that is gone as failed", async () => {
    const batch = env.DB.batch([guard(env.DB, "(SELECT sync_revision FROM users WHERE id = ?) = 0", "gone")]);
    expect(isGuardFailure(await batch.catch((reason: unknown) => reason))).toBe(true);
  });
  it("numbers changes above every cursor of the former server", async () => {
    const first = env.DB.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'change_log'").first<number>("seq");
    expect(await first).toBeGreaterThanOrEqual(1_000_000_000);
  });
  it("recognizes unique violations by column", async () => {
    const { email } = await createUser();
    const error = await env.DB.prepare("INSERT INTO users (id, email, created_at, updated_at) VALUES ('x', ?, '', '')")
      .bind(email).run().catch((reason: unknown) => reason);
    expect(isUniqueViolation(error, "users.email")).toBe(true);
    expect(isUniqueViolation(error, "users.id")).toBe(false);
  });
  it("splits large row sets into valid JSON chunks", () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ i, text: "é".repeat(4000) }));
    const chunks = jsonChunks(rows);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.flatMap((chunk) => JSON.parse(chunk))).toEqual(rows);
    expect(jsonChunks([])).toEqual([]);
  });
});

describe("HTTP boundary", () => {
  it("serves health and version without authentication", async () => {
    expect((await api("GET", "/health/live")).body).toEqual({ status: "ok" });
    expect((await api("GET", "/health/ready")).body).toEqual({ status: "ready" });
    expect((await api("GET", "/v1")).body).toEqual({ name: "CubeTimer Sync API", version: "v1" });
  });
  it("sets security headers on every response", async () => {
    const { status, headers } = await api("GET", "/nope");
    expect(status).toBe(404);
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(headers.get("Strict-Transport-Security")).toBe("max-age=31536000; includeSubDomains; preload");
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
  it("answers 405 with the allowed methods", async () => {
    const { status, headers } = await api("POST", "/health/live");
    expect(status).toBe(405);
    expect(headers.get("Allow")).toBe("GET");
  });
  it("allows CORS only for configured origins", async () => {
    const allowed = await api("OPTIONS", "/v1/sync", { headers: { Origin: "https://app.example.test" } });
    expect(allowed.status).toBe(204);
    expect(allowed.headers.get("Access-Control-Allow-Origin")).toBe("https://app.example.test");
    expect(allowed.headers.get("Access-Control-Allow-Methods")).toContain("PUT");
    expect(allowed.headers.get("Access-Control-Max-Age")).toBe("7200");
    const denied = await api("OPTIONS", "/v1/sync", { headers: { Origin: "https://evil.example" } });
    expect(denied.headers.has("Access-Control-Allow-Origin")).toBe(false);
  });
});

it("decodes percent-encoded path parameters", async () => {
  const { token } = await createUser();
  const id = crypto.randomUUID();
  expect((await api("GET", `/v1/sessions/%7B${id}%7D/solves`, { token })).status).toBe(200);
  expect((await api("GET", "/v1/sessions/%zz/solves", { token })).body.error.code).toBe("invalid_session_id");
});
