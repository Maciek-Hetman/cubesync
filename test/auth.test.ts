import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import * as service from "../src/auth/service.ts";
import { parseAccessToken, tokenHash } from "../src/auth/tokens.ts";
import { timestampFromMillis } from "../src/time.ts";
import { deps, racing } from "./auth-support.ts";
import { api, config, createUser } from "./helpers.ts";
import { interceptBatches, rawSync, seedChanges, setDevice, solveUpsert, sync, testDevice } from "./sync-helpers.ts";

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "an even better password";

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  vi.restoreAllMocks();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

/** The token of the latest link "emailed" to the address, or null. */
function emailedToken(email: string, page: "verify-email" | "reset-password"): string | null {
  const url = warn.mock.calls
    .map(([entry]) => entry as { message: string; recipient: string; url: string })
    .filter((entry) => entry.message === "development_one_time_link" && entry.recipient === email)
    .map((entry) => entry.url)
    .findLast((link) => link.startsWith(`cubetimer://auth/${page}?token=`));
  return url ? new URL(url).searchParams.get("token") : null;
}

const post = (path: string, body: unknown) => api("POST", `/v1/auth/${path}`, { body });
const refresh = (token: string) => post("refresh", { refresh_token: token });
const failure = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
const newEmail = () => `${crypto.randomUUID()}@example.test`;

const INVALID_CREDENTIALS = failure(401, "invalid_credentials", "email or password is incorrect");
const INVALID_TOKEN = failure(400, "invalid_token", "token is invalid or expired");
const INVALID_REFRESH_TOKEN = failure(401, "invalid_refresh_token", "refresh token is invalid or expired");
const REUSED = failure(409, "refresh_token_reused", "refresh token reuse detected; sign in again");

/** Registers and verifies an account over HTTP. */
async function signUp(): Promise<{ id: string; email: string; access: string; refresh: string }> {
  const email = newEmail();
  expect((await post("register", { email, password: PASSWORD })).status).toBe(202);
  const { status, body } = await post("email/verify", { token: emailedToken(email, "verify-email") });
  expect(status).toBe(200);
  return { id: body.user.id, email, access: body.access_token, refresh: body.refresh_token };
}

async function requestReset(email: string): Promise<string> {
  expect((await post("password/forgot", { email })).status).toBe(202);
  return emailedToken(email, "reset-password")!;
}

/** Moves past rotations out of the retry grace window. */
async function ageRotations(userId: string): Promise<void> {
  await env.DB.prepare("UPDATE refresh_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NOT NULL")
    .bind(timestampFromMillis(Date.now() - 31_000), userId).run();
}

async function expireRefreshTokens(userId: string): Promise<void> {
  await env.DB.prepare("UPDATE refresh_tokens SET expires_at = ? WHERE user_id = ?")
    .bind(timestampFromMillis(Date.now()), userId).run();
}

function count(table: string, userId: string): Promise<number | null> {
  const column = table === "users" ? "id" : "user_id";
  return env.DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).bind(userId).first<number>("n");
}

function activeTokens(userId: string): Promise<number | null> {
  return env.DB.prepare("SELECT count(*) AS n FROM refresh_tokens WHERE user_id = ? AND revoked_at IS NULL")
    .bind(userId).first<number>("n");
}

describe("registration", () => {
  it("requires verification, then signs in", async () => {
    const email = newEmail();
    expect(await post("register", { email: `  ${email.toUpperCase()} `, password: PASSWORD }))
      .toMatchObject({ status: 202, body: { status: "verification_required" } });
    expect(await post("login", { email, password: PASSWORD }))
      .toMatchObject(failure(403, "email_not_verified", "verify your email before signing in"));

    const verified = await post("email/verify", { token: emailedToken(email, "verify-email") });
    expect(verified.status).toBe(200);
    expect(verified.body).toEqual({
      access_token: expect.any(String), refresh_token: expect.stringMatching(/^[\w-]{43}$/), token_type: "Bearer",
      expires_in: 900, user: { id: expect.any(String), email, email_verified: true, user_role: "user" },
    });
    expect(await parseAccessToken(config, verified.body.access_token))
      .toEqual({ userId: verified.body.user.id, emailVerified: true, role: "user" });

    const login = await post("login", { email: ` ${email.toUpperCase()}`, password: PASSWORD });
    expect(login).toMatchObject({ status: 200, body: { user: verified.body.user } });
    expect(await post("login", { email, password: "wrong password" })).toMatchObject(INVALID_CREDENTIALS);
  });

  it("stores only hashes of tokens and passwords", async () => {
    const { id, refresh: raw } = await signUp();
    const stored = await env.DB.prepare(
      `SELECT (SELECT password_hash FROM password_credentials WHERE user_id = ?1) AS password,
              (SELECT token_hash FROM refresh_tokens WHERE user_id = ?1) AS refresh`,
    ).bind(id).first();
    expect(stored).toEqual({ password: expect.stringMatching(/^\$argon2id\$/), refresh: await tokenHash(raw) });
  });

  it("rejects an invalid email or password", async () => {
    expect(await post("register", { email: "Name <a@example.test>", password: PASSWORD }))
      .toMatchObject(failure(400, "invalid_email", "email address is invalid"));
    expect(await post("register", { email: newEmail(), password: "short" }))
      .toMatchObject(failure(400, "invalid_password", "password must contain at least 10 characters"));
  });

  it("lets exactly one of several concurrent registrations win", async () => {
    const email = newEmail();
    const results = await Promise.all([1, 2, 3].map(() => post("register", { email, password: PASSWORD })));
    expect(results.map((result) => result.status).sort()).toEqual([202, 409, 409]);
    expect(results.find((result) => result.status === 409))
      .toMatchObject(failure(409, "email_in_use", "an account already exists for this email"));
    expect((await post("email/verify", { token: emailedToken(email, "verify-email") })).status).toBe(200);
  });

  it("keeps the account when the email cannot be sent", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const email = newEmail();
    const EMAIL = { send: () => Promise.reject(new Error("refused")) } as unknown as SendEmail;
    const failing = { env: { ...env, EMAIL }, config: { ...config, logOneTimeLinks: false } };
    await expect(service.register(failing, email, PASSWORD))
      .rejects.toMatchObject({
        status: 503, code: "email_delivery_failed",
        message: "account created, but verification email could not be sent",
      });
    expect((await post("email/resend", { email })).status).toBe(202);
    expect((await post("email/verify", { token: emailedToken(email, "verify-email") })).status).toBe(200);
  });
});

describe("request bodies", () => {
  it.each([
    ["register", { email: "a@example.test", password: PASSWORD, admin: true }],
    ["login", { email: 1, password: PASSWORD }],
    ["refresh", { refreshToken: "x" }],
    ["federated/google", { id_token: "x", provider: "google" }],
    ["logout", "{"],
    ["email/verify", []],
  ])("rejects an invalid body for %s", async (path, body) =>
    expect(await post(path, body)).toMatchObject(failure(400, "invalid_json", "request body is invalid")));

  it("treats missing fields as empty", async () => {
    expect(await post("login", {})).toMatchObject(INVALID_CREDENTIALS);
    expect(await post("email/verify", {})).toMatchObject(INVALID_TOKEN);
    expect(await post("refresh", {})).toMatchObject(INVALID_REFRESH_TOKEN);
    expect((await post("logout", {})).status).toBe(204);
  });
});

describe("login", () => {
  it("does the same work and gives the same answer for unknown emails", async () => {
    const compare = vi.spyOn(crypto.subtle, "timingSafeEqual");
    expect(await post("login", { email: newEmail(), password: PASSWORD })).toMatchObject(INVALID_CREDENTIALS);
    expect(compare).toHaveBeenCalledOnce();
  });

  it("answers a short password like any wrong password", async () => {
    const { email } = await signUp();
    expect(await post("login", { email, password: "short" })).toMatchObject(INVALID_CREDENTIALS);
  });

  it("issues no session when the password changes while it is being verified", async () => {
    const { id, email } = await signUp();
    const race = racing(() => service.changePassword(deps, id, PASSWORD, NEW_PASSWORD));
    await expect(service.login(race, email, PASSWORD)).rejects.toMatchObject({ code: "invalid_credentials" });
    expect(await activeTokens(id)).toBe(0);
  });
});

describe("one-time tokens", () => {
  it("resends verification only to unverified accounts and invalidates the previous link", async () => {
    const email = newEmail();
    await post("register", { email, password: PASSWORD });
    const first = emailedToken(email, "verify-email");
    expect(await post("email/resend", { email })).toMatchObject({ status: 202, body: { status: "accepted" } });
    const second = emailedToken(email, "verify-email");
    expect(second).not.toBe(first);
    expect(await post("email/verify", { token: first })).toMatchObject(INVALID_TOKEN);
    expect((await post("email/verify", { token: second })).status).toBe(200);

    warn.mockClear();
    expect((await post("email/resend", { email })).status).toBe(202);
    expect((await post("email/resend", { email: newEmail() })).status).toBe(202);
    expect((await post("password/forgot", { email: newEmail() })).status).toBe(202);
    expect(warn).not.toHaveBeenCalled();
  });

  it("redeems a token exactly once under concurrency", async () => {
    const email = newEmail();
    await post("register", { email, password: PASSWORD });
    const token = emailedToken(email, "verify-email");
    const results = await Promise.all([1, 2, 3, 4].map(() => post("email/verify", { token })));
    expect(results.map((result) => result.status).sort()).toEqual([200, 400, 400, 400]);
    const { id } = results.find((result) => result.status === 200)!.body.user;
    expect(await count("refresh_tokens", id)).toBe(1);
  });

  it("changes nothing when another request redeems the reset token first", async () => {
    const { id, email } = await signUp();
    const token = await requestReset(email);
    const race = racing(() => service.resetPassword(deps, token, NEW_PASSWORD));
    await expect(service.resetPassword(race, token, "the losing password"))
      .rejects.toMatchObject({ code: "invalid_token" });
    expect(await activeTokens(id)).toBe(1);
    expect((await post("login", { email, password: "the losing password" })).status).toBe(401);
    expect((await post("login", { email, password: NEW_PASSWORD })).status).toBe(200);
  });

  it("rejects expired tokens and tokens of the other kind", async () => {
    const { id, email } = await signUp();
    const token = await requestReset(email);
    expect(await post("email/verify", { token })).toMatchObject(INVALID_TOKEN);
    await env.DB.prepare("UPDATE one_time_tokens SET expires_at = ? WHERE user_id = ?")
      .bind(timestampFromMillis(Date.now()), id).run();
    expect(await post("password/reset", { token, new_password: NEW_PASSWORD })).toMatchObject(INVALID_TOKEN);
    expect((await post("login", { email, password: PASSWORD })).status).toBe(200);
  });
});

describe("password reset", () => {
  it("sets the password, verifies the email and ends every other session", async () => {
    const email = newEmail();
    await post("register", { email, password: PASSWORD });
    const first = await post("password/reset", { token: await requestReset(email), new_password: NEW_PASSWORD });
    expect(first).toMatchObject({ status: 200, body: { user: { email, email_verified: true } } });
    expect((await post("login", { email, password: PASSWORD })).status).toBe(401);
    const login = await post("login", { email, password: NEW_PASSWORD });
    expect(login.status).toBe(200);

    const second = await post("password/reset", { token: await requestReset(email), new_password: PASSWORD });
    expect(await refresh(first.body.refresh_token)).toMatchObject(REUSED);
    expect(await refresh(login.body.refresh_token)).toMatchObject(REUSED);
    expect((await refresh(second.body.refresh_token)).status).toBe(200);
  });

  it("keeps the token usable after an unacceptable password", async () => {
    const { email } = await signUp();
    const token = await requestReset(email);
    expect(await post("password/reset", { token, new_password: "short" }))
      .toMatchObject(failure(400, "invalid_password", "password must contain at least 10 characters"));
    expect((await post("password/reset", { token, new_password: NEW_PASSWORD })).status).toBe(200);
  });
});

describe("refresh", () => {
  it("rotates and allows a retry within the grace window", async () => {
    const user = await signUp();
    const rotated = await refresh(user.refresh);
    expect(rotated).toMatchObject({
      status: 200, body: { user: { id: user.id, email: user.email, email_verified: true, user_role: "user" } },
    });
    expect(rotated.body.refresh_token).not.toBe(user.refresh);
    expect((await refresh(user.refresh)).status).toBe(200);
    expect((await refresh(rotated.body.refresh_token)).status).toBe(200);
  });

  it("lets concurrent refreshes of one token all succeed in one family", async () => {
    const user = await signUp();
    const results = await Promise.all([1, 2, 3, 4].map(() => refresh(user.refresh)));
    expect(results.map((result) => result.status)).toEqual([200, 200, 200, 200]);
    expect(new Set(results.map((result) => result.body.refresh_token)).size).toBe(4);
    const families = await env.DB.prepare("SELECT count(DISTINCT family_id) AS n FROM refresh_tokens WHERE user_id = ?")
      .bind(user.id).first("n");
    expect(families).toBe(1);
  });

  it("revokes the whole family, and only it, on reuse after the grace window", async () => {
    const user = await signUp();
    const other = await post("login", { email: user.email, password: PASSWORD });
    const rotated = await refresh(user.refresh);
    await ageRotations(user.id);
    expect(await refresh(user.refresh)).toMatchObject(REUSED);
    expect(await activeTokens(user.id)).toBe(1);
    expect(await refresh(rotated.body.refresh_token)).toMatchObject(REUSED);
    expect((await refresh(other.body.refresh_token)).status).toBe(200);
  });

  it("rejects unknown and expired tokens, and treats a used expired token as reuse", async () => {
    const user = await signUp();
    expect(await refresh("unknown")).toMatchObject(INVALID_REFRESH_TOKEN);
    await expireRefreshTokens(user.id);
    expect(await refresh(user.refresh)).toMatchObject(INVALID_REFRESH_TOKEN);
    expect(await activeTokens(user.id)).toBe(1);

    const login = await post("login", { email: user.email, password: PASSWORD });
    await refresh(login.body.refresh_token);
    await expireRefreshTokens(user.id);
    expect(await refresh(login.body.refresh_token)).toMatchObject(REUSED);
    expect(await activeTokens(user.id)).toBe(1);
  });

  it("never mints a token that survives a concurrent revocation", async () => {
    const user = await signUp();
    const race = racing(() => service.changePassword(deps, user.id, PASSWORD, NEW_PASSWORD));
    await expect(service.refresh(race, user.refresh)).rejects.toMatchObject({ code: "refresh_token_reused" });
    expect(await activeTokens(user.id)).toBe(0);

    const { body } = await post("login", { email: user.email, password: NEW_PASSWORD });
    const attempts = () => [1, 2, 3].map(() => service.refresh(deps, body.refresh_token));
    await Promise.allSettled([
      ...attempts(), service.changePassword(deps, user.id, NEW_PASSWORD, PASSWORD), ...attempts(),
    ]);
    expect(await activeTokens(user.id)).toBe(0);
  });

  it("carries the stored role into the new session", async () => {
    const user = await signUp();
    await env.DB.prepare("UPDATE users SET user_role = 'admin' WHERE id = ?").bind(user.id).run();
    const { body } = await refresh(user.refresh);
    expect(body.user.user_role).toBe("admin");
    expect((await parseAccessToken(config, body.access_token)).role).toBe("admin");
  });
});

describe("logout", () => {
  it("ends one session without touching others", async () => {
    const user = await signUp();
    const other = await post("login", { email: user.email, password: PASSWORD });
    expect(await post("logout", { refresh_token: user.refresh })).toMatchObject({ status: 204, body: "" });
    expect(await refresh(user.refresh)).toMatchObject(REUSED);
    expect((await refresh(other.body.refresh_token)).status).toBe(200);
  });

  it("makes any later use of the token revoke its family", async () => {
    const user = await signUp();
    const rotated = await refresh(user.refresh);
    await post("logout", { refresh_token: user.refresh });
    expect(await activeTokens(user.id)).toBe(1);
    expect(await refresh(user.refresh)).toMatchObject(REUSED);
    expect(await refresh(rotated.body.refresh_token)).toMatchObject(REUSED);
    expect(await activeTokens(user.id)).toBe(0);
  });
});

describe("changing the password", () => {
  const change = (token: string, body: unknown) => api("PUT", "/v1/me/password", { token, body });
  const WRONG = failure(401, "invalid_credentials", "incorrect current password");

  it("requires the current password and ends every session", async () => {
    const user = await signUp();
    expect(await change(user.access, { current_password: "wrong password", new_password: NEW_PASSWORD }))
      .toMatchObject(WRONG);
    expect(await change(user.access, { new_password: "short" })).toMatchObject(WRONG);
    expect(await change(user.access, { current_password: PASSWORD, new_password: "short" }))
      .toMatchObject(failure(400, "invalid_password", "password must contain at least 10 characters"));
    expect(await activeTokens(user.id)).toBe(1);

    expect((await change(user.access, { current_password: PASSWORD, new_password: NEW_PASSWORD })).status).toBe(204);
    expect(await activeTokens(user.id)).toBe(0);
    expect((await post("login", { email: user.email, password: PASSWORD })).status).toBe(401);
    expect((await post("login", { email: user.email, password: NEW_PASSWORD })).status).toBe(200);
  });

  it("does not let the old password override a reset that finished meanwhile", async () => {
    const user = await signUp();
    const token = await requestReset(user.email);
    const race = racing(() => service.resetPassword(deps, token, NEW_PASSWORD));
    await expect(service.changePassword(race, user.id, PASSWORD, "password of an intruder"))
      .rejects.toMatchObject({ code: "invalid_credentials" });
    expect((await post("login", { email: user.email, password: NEW_PASSWORD })).status).toBe(200);
  });

  it("reports accounts without a password", async () => {
    const { token } = await createUser();
    expect(await change(token, { current_password: "", new_password: NEW_PASSWORD })).toMatchObject(
      failure(409, "password_not_set", "this account has no password; use password reset to create one"));
  });
});

describe("the account", () => {
  it("returns the profile, also before verification", async () => {
    const user = await createUser({ verified: false });
    const { status, body } = await api("GET", "/v1/me", { token: user.token });
    expect(status).toBe(200);
    expect(body).toEqual({ id: user.id, email: user.email, email_verified: false, user_role: "user" });
    expect((await api("GET", "/v1/me")).status).toBe(401);
  });

  it("is deleted with everything it owns and nothing else", async () => {
    const [user, bystander] = [await signUp(), await signUp()];
    const now = timestampFromMillis(Date.now());
    const [device, session] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const { id } of [user, bystander]) {
      const insert = (sql: string, ...values: unknown[]) => env.DB.prepare(sql).bind(id, ...values);
      await env.DB.batch([
        insert("INSERT INTO identities (user_id, id, provider, subject, created_at) VALUES (?, ?, 'google', ?, ?)",
          crypto.randomUUID(), id, now),
        insert("INSERT INTO devices (user_id, id, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?)", device, now, now),
        insert(`INSERT INTO cube_sessions (user_id, id, event, kind, started_at, updated_at)
                VALUES (?, ?, '333', 'manual', ?, ?)`, session, now, now),
        insert(`INSERT INTO solves (user_id, id, session_id, duration_ms, penalty, solved_at, event, updated_at)
                VALUES (?, ?, ?, 1, 'none', ?, '333', ?)`, crypto.randomUUID(), session, now, now),
        insert(`INSERT INTO processed_mutations (user_id, device_id, mutation_id, outcome, created_at)
                VALUES (?, ?, ?, '{}', ?)`, device, crypto.randomUUID(), now),
        insert(`INSERT INTO change_log (user_id, entity_type, entity_id, operation, version, payload, created_at)
                VALUES (?, 'session', ?, 'upsert', 1, '{}', ?)`, session, now),
      ]);
    }
    const tables = [
      "users", "password_credentials", "identities", "refresh_tokens", "one_time_tokens", "devices", "cube_sessions",
      "solves", "processed_mutations", "change_log",
    ];
    for (const table of tables) expect([table, await count(table, user.id)]).toEqual([table, 1]);

    expect(await api("DELETE", "/v1/me", { token: user.access })).toMatchObject({ status: 204, body: "" });
    for (const table of tables) {
      expect([table, await count(table, user.id), await count(table, bystander.id)]).toEqual([table, 0, 1]);
    }
    expect(await refresh(user.refresh)).toMatchObject(INVALID_REFRESH_TOKEN);
    expect(await post("login", { email: user.email, password: PASSWORD })).toMatchObject(INVALID_CREDENTIALS);

    // The access token outlives the account.
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await api("GET", "/v1/me", { token: user.access }))
      .toMatchObject(failure(500, "internal_error", "request could not be completed"));
    expect((await api("DELETE", "/v1/me", { token: user.access })).status).toBe(204);
  });

  it("is deleted in chunks when it is large, and still works if that is interrupted", async () => {
    const user = await createUser();
    const device = testDevice();
    const now = timestampFromMillis(Date.now());
    const ids = await seedChanges(user, 12_000);
    await setDevice(user, device, 0, now);
    const numbers = "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 12000)";
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO solves (user_id, id, duration_ms, penalty, solved_at, event, updated_at)
         ${numbers} SELECT ?1, printf('%08x-0000-4000-8000-000000000000', i), 1, 'none', ?2, '3x3', ?2 FROM n`,
      ).bind(user.id, now),
      env.DB.prepare(
        `INSERT INTO processed_mutations (user_id, device_id, mutation_id, outcome, created_at)
         ${numbers} SELECT ?1, ?2, printf('%08x-0000-4000-8000-000000000000', i), '{}', ?3 FROM n`,
      ).bind(user.id, device.id, now),
    ]);
    const left = () => Promise.all(["change_log", "processed_mutations", "solves"].map((table) => count(table, user.id)));

    const interrupted = interceptBatches(async (batch) => {
      if (batch === 2) throw new Error("interrupted");
    });
    await expect(service.deleteAccount({ env: { ...env, DB: interrupted }, config }, user.id)).rejects.toThrow("interrupted");
    expect(await left()).toEqual([7000, 7000, 7000]);
    // Changes are missing, so no older cursor may be accepted.
    for (const cursor of [0, ids[4_999], ids.at(-2)]) expect((await rawSync(user, device, { cursor })).status).toBe(409);
    const { body } = await api("POST", "/v1/snapshot", { token: user.token, body: { device } });
    expect(body.cursor).toBe(ids.at(-1));
    const pushed = await sync(user, device, { cursor: body.cursor, mutations: [solveUpsert()] });
    expect(pushed.outcomes[0].status).toBe("accepted");

    const beforeUser: (number | null)[][] = [];
    const observed = interceptBatches(async () => {
      beforeUser.push(await left());
    });
    await service.deleteAccount({ env: { ...env, DB: observed }, config }, user.id);
    expect(beforeUser).toEqual([[7001, 7001, 7001], [2001, 2001, 5000]]);
    expect(await left()).toEqual([0, 0, 0]);
    expect(await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(user.id).first()).toBeNull();
  });
});

it("rate limits the public auth routes per client", async () => {
  const call = (path: string) =>
    api("POST", `/v1/auth/${path}`, { body: {}, headers: { "CF-Connecting-IP": "192.0.2.77" } });
  const paths = [
    "register", "email/resend", "email/verify", "login", "refresh", "logout", "password/forgot", "password/reset",
    "federated/google",
  ];
  for (const path of [...paths, "logout"]) expect([path, (await call(path)).status]).not.toEqual([path, 429]);
  for (const path of paths) expect([path, (await call(path)).status]).toEqual([path, 429]);
  expect((await call("link/google")).status).toBe(401);
});

it("rate limits IPv6 clients by their /64 network", async () => {
  const logout = async (address: string) =>
    (await api("POST", "/v1/auth/logout", { body: {}, headers: { "CF-Connecting-IP": address } })).status;
  for (const address of [
    "2001:db8:0:7::1", "2001:DB8:0:7::2", "2001:0db8:0000:0007:1:2:3:4", "2001:db8::7:5:6:7:8", "2001:db8:0:7:ffff::",
  ]) {
    expect([await logout(address), await logout(address)]).toEqual([204, 204]);
  }
  expect(await logout("2001:db8:0:7:aaaa:bbbb:cccc:dddd")).toBe(429);
  expect(await logout("2001:db8:0:8::1")).toBe(204);
});

it("rate limits password changes and linking per user, from any address", async () => {
  const [user, other] = [await createUser(), await createUser()];
  const attempt = async (token: string, i: number) =>
    (await (i % 2 ? api("PUT", "/v1/me/password", { token, body: {} })
      : api("POST", "/v1/auth/link/google", { token, body: {} }))).status;
  for (let i = 0; i < 10; i++) expect(await attempt(user.token, i)).not.toBe(429);
  expect([await attempt(user.token, 0), await attempt(user.token, 1)]).toEqual([429, 429]);
  expect(await attempt(other.token, 0)).toBe(401);
});
