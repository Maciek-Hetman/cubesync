import { env } from "cloudflare:workers";
import { type CryptoKey, exportJWK, generateKeyPair, importJWK, type JWTPayload, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hashPassword } from "../src/auth/password.ts";
import * as service from "../src/auth/service.ts";
import { randomToken } from "../src/auth/tokens.ts";
import { timestampFromMillis } from "../src/time.ts";
import { deps, racing } from "./auth-support.ts";
import { api, createUser } from "./helpers.ts";

const JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const NONCE = "test-nonce";

let googleKey: CryptoKey;
let googlePSSKey: CryptoKey;
let foreignKey: CryptoKey;
let respondWithKeys: () => Response;
let respondWithToken: (form: URLSearchParams) => Response | Promise<Response>;
const requested: string[] = [];

beforeAll(async () => {
  const google = await generateKeyPair("RS256", { extractable: true });
  googleKey = google.privateKey;
  googlePSSKey = await importJWK(await exportJWK(googleKey), "PS256") as CryptoKey;
  foreignKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...await exportJWK(google.publicKey), kid: "google-key", use: "sig" };
  respondWithKeys = () => Response.json({ keys: [jwk] });
});

beforeEach(() => {
  respondWithToken = () => {
    throw new Error("unexpected code exchange");
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    requested.push(request.url);
    if (request.url === JWKS_URL) return respondWithKeys();
    if (request.url === TOKEN_URL) return respondWithToken(new URLSearchParams(await request.text()));
    throw new Error(`unexpected request to ${request.url}`);
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface Person {
  sub: string;
  email: string;
}
const newPerson = (): Person => ({ sub: crypto.randomUUID(), email: `${crypto.randomUUID()}@example.test` });

/** Signs an ID token as Google would, with any claim overridden or, when undefined, removed. */
function idToken(claims: JWTPayload, key = googleKey, header = { alg: "RS256", kid: "google-key" }): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: "https://accounts.google.com", aud: "test-client", iat: now, exp: now + 300,
    email_verified: true, nonce: NONCE, ...claims,
  }).setProtectedHeader(header).sign(key);
}

const post = (body: unknown, provider = "google") => api("POST", `/v1/auth/federated/${provider}`, { body });
const link = (token: string, body: unknown) => api("POST", "/v1/auth/link/google", { token, body });
const withToken = (token: string) => ({ id_token: token, client_id: "test-client", nonce: NONCE });
const input = (token: string) =>
  ({ idToken: token, clientId: "test-client", nonce: NONCE, code: "", redirectURI: "", codeVerifier: "" });
const signIn = async (person: Person) => post(withToken(await idToken({ ...person })));
const failure = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });
const rejected = (message: string) => failure(401, "invalid_social_token", message);

const LINK_REQUIRED =
  failure(409, "account_link_required", "sign in to the existing account, then link this provider");
const IDENTITY_IN_USE = failure(409, "identity_in_use", "this identity belongs to another account");

function identities(userId: string) {
  return env.DB.prepare("SELECT provider, subject, email FROM identities WHERE user_id = ?").bind(userId).all()
    .then(({ results }) => results);
}

// First in this file on purpose: nothing has fetched the keys yet.
it("reports a failed key fetch as our failure, then recovers", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const working = respondWithKeys;
  const internal = failure(500, "internal_error", "request could not be completed");
  const person = newPerson();
  respondWithKeys = () => new Response("unavailable", { status: 503 });
  expect(await signIn(person)).toMatchObject(internal);
  respondWithKeys = () => new Response("not json");
  expect(await signIn(person)).toMatchObject(internal);
  respondWithKeys = () => Response.json({ unexpected: true });
  expect(await signIn(person)).toMatchObject(internal);
  respondWithKeys = working;
  expect((await signIn(person)).status).toBe(200);
});

describe("token verification", () => {
  it("fetches Google's keys once for many logins", async () => {
    await signIn(newPerson());
    requested.length = 0;
    for (let i = 0; i < 5; i++) expect((await signIn(newPerson())).status).toBe(200);
    expect(requested).toEqual([]);
  });

  it("accepts both issuer spellings, several audiences and a textual email_verified", async () => {
    const unusual = { iss: "accounts.google.com", aud: ["other", "test-client"], email_verified: "true" };
    expect((await post(withToken(await idToken({ ...newPerson(), ...unusual })))).status).toBe(200);
  });

  it("checks the request before the token", async () => {
    expect(await post({ id_token: "x", client_id: "test-client" })).toMatchObject(rejected("nonce is required"));
    expect(await post({ id_token: "x", nonce: NONCE })).toMatchObject(rejected("client_id is not allowed"));
    expect(await post({ id_token: "x", client_id: "other", nonce: NONCE }))
      .toMatchObject(rejected("client_id is not allowed"));
    expect(await post(withToken("x"), "apple")).toMatchObject(rejected("client_id is not allowed"));
  });

  it.each<[string, () => Promise<string> | string]>([
    ["malformed", () => "this.is-not.a-valid-jwt-token!"],
    ["not even three parts", () => "garbage"],
    ["expired", () => idToken({ ...newPerson(), exp: Math.floor(Date.now() / 1000) - 1 })],
    ["without an expiry", () => idToken({ ...newPerson(), exp: undefined })],
    ["from another issuer", () => idToken({ ...newPerson(), iss: "https://evil.example" })],
    ["signed by another key", () => idToken({ ...newPerson() }, foreignKey)],
    ["signed by an unknown key", () => idToken({ ...newPerson() }, foreignKey, { alg: "RS256", kid: "foreign-key" })],
    ["signed by Google's key with another algorithm", () =>
      idToken({ ...newPerson() }, googlePSSKey, { alg: "PS256", kid: "google-key" })],
    ["signed with another kind of key", async () => {
      const { privateKey } = await generateKeyPair("ES256");
      return idToken({ ...newPerson() }, privateKey, { alg: "ES256", kid: "google-key" });
    }],
    ["unsigned", async () => {
      const [, payload] = (await idToken({ ...newPerson() })).split(".");
      return `${btoa('{"alg":"none"}').replace(/=+$/, "")}.${payload}.`;
    }],
    ["tampered with", async () => {
      const [header, , signature] = (await idToken({ ...newPerson() })).split(".");
      const [, payload] = (await idToken({ ...newPerson() })).split(".");
      return `${header}.${payload}.${signature}`;
    }],
  ])("rejects a token that is %s", async (_, token) =>
    expect(await post(withToken(await token()))).toMatchObject(rejected("identity token is invalid")));

  it.each<[string, JWTPayload, string]>([
    ["for another client", { aud: "other" }, "identity token audience or nonce is invalid"],
    ["with another nonce", { nonce: "other" }, "identity token audience or nonce is invalid"],
    ["with an unverified email", { email_verified: false }, "provider must supply a verified email"],
    ["with a textual unverified email", { email_verified: "false" }, "provider must supply a verified email"],
    ["without email_verified", { email_verified: undefined }, "provider must supply a verified email"],
    ["with an empty subject", { sub: "" }, "provider must supply a verified email"],
    ["without an email", { email: undefined }, "provider must supply a verified email"],
    ["with a non-text email", { email: 7 }, "identity claims are invalid"],
  ])("rejects a token %s", async (_, claims, message) =>
    expect(await post(withToken(await idToken({ ...newPerson(), ...claims })))).toMatchObject(rejected(message)));
});

describe("authorization codes", () => {
  const body = {
    code: "the-code", client_id: "test-client", redirect_uri: "app://callback", code_verifier: "verifier", nonce: NONCE,
  };

  it("exchanges the code for an ID token", async () => {
    const person = newPerson();
    let sent: Record<string, string> = {};
    respondWithToken = async (form) => {
      sent = Object.fromEntries(form);
      return Response.json({ access_token: "unused", id_token: await idToken({ ...person }) });
    };
    expect(await post(body)).toMatchObject({ status: 200, body: { user: { email: person.email } } });
    expect(sent).toEqual({
      grant_type: "authorization_code", code: "the-code", redirect_uri: "app://callback", code_verifier: "verifier",
      client_id: "test-client", client_secret: "test-google-secret",
    });
  });

  it.each(["code", "redirect_uri", "code_verifier"])("requires %s", async (field) =>
    expect(await post({ ...body, [field]: "" })).toMatchObject(
      failure(401, "invalid_social_code", "code, redirect_uri, and code_verifier are required")));

  it.each<[string, () => Response]>([
    ["an error status", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
    ["an error with status 200", () => Response.json({ error: "invalid_grant", access_token: "a", id_token: "b" })],
    ["no access token", () => Response.json({ id_token: "b" })],
    ["no JSON", () => new Response("oops")],
    ["no answer", () => {
      throw new TypeError("network failure");
    }],
  ])("reports %s as a failed exchange", async (_, respond) => {
    respondWithToken = respond;
    expect(await post(body))
      .toMatchObject(failure(401, "invalid_social_code", "authorization code exchange failed"));
  });

  it("requires an ID token in the answer", async () => {
    respondWithToken = () => Response.json({ access_token: "a" });
    expect(await post(body)).toMatchObject(rejected("id_token or code is required"));
  });
});

describe("federated sign-in", () => {
  it("creates a verified account and finds it again by subject", async () => {
    const person = newPerson();
    const first = await post(withToken(await idToken({ sub: person.sub, email: ` ${person.email.toUpperCase()} ` })));
    expect(first).toMatchObject({
      status: 200,
      body: { token_type: "Bearer", user: { email: person.email, email_verified: true, user_role: "user" } },
    });
    const { id } = first.body.user;
    expect(await identities(id)).toEqual([{ provider: "google", subject: person.sub, email: person.email }]);

    const renamed = await signIn({ sub: person.sub, email: newPerson().email });
    expect(renamed).toMatchObject({ status: 200, body: { user: { id, email: person.email } } });
    const refreshed = await api("POST", "/v1/auth/refresh", { body: { refresh_token: renamed.body.refresh_token } });
    expect(refreshed.status).toBe(200);
  });

  it("never merges into a verified account with the same email", async () => {
    const user = await createUser();
    expect(await signIn({ sub: crypto.randomUUID(), email: user.email })).toMatchObject(LINK_REQUIRED);
    expect(await identities(user.id)).toEqual([]);
  });

  it("resolves concurrent first sign-ins without an internal error", async () => {
    const person = newPerson();
    const results = await Promise.all([1, 2, 3, 4].map(() => signIn(person)));
    expect(results.filter((result) => result.status === 200).length).toBeGreaterThan(0);
    for (const result of results) if (result.status !== 200) expect(result).toMatchObject(LINK_REQUIRED);
    expect((await signIn(person)).status).toBe(200);
  });

  it("maps lost signup races to the matching conflict and leaves nothing behind", async () => {
    const person = newPerson();
    const token = await idToken({ ...person });
    await expect(service.federatedLogin(racing(() => signIn(person)), "google", input(token)))
      .rejects.toMatchObject({ status: 409, code: "account_link_required" });

    const [sub, first, second] = [crypto.randomUUID(), newPerson().email, newPerson().email];
    const race = racing(() => signIn({ sub, email: first }));
    await expect(service.federatedLogin(race, "google", input(await idToken({ sub, email: second }))))
      .rejects.toMatchObject({ status: 409, code: "identity_in_use" });
    expect(await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(second).first()).toBeNull();
  });
});

describe("claiming an unverified account", () => {
  /** An account registered by someone who never proved to own the email. */
  async function squat() {
    const user = await createUser({ verified: false });
    const [verify, reset, refresh] = [await randomToken(), await randomToken(), await randomToken()];
    const now = timestampFromMillis(Date.now());
    const later = timestampFromMillis(Date.now() + 60_000);
    const oneTime = env.DB.prepare(
      "INSERT INTO one_time_tokens (id, user_id, kind, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    await env.DB.batch([
      env.DB.prepare("INSERT INTO password_credentials (user_id, password_hash, updated_at) VALUES (?, ?, ?)")
        .bind(user.id, await hashPassword("attacker password 123"), now),
      oneTime.bind(crypto.randomUUID(), user.id, "verify_email", verify.hash, later, now),
      oneTime.bind(crypto.randomUUID(), user.id, "reset_password", reset.hash, later, now),
      env.DB.prepare(
        `INSERT INTO refresh_tokens (id, family_id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).bind(crypto.randomUUID(), crypto.randomUUID(), user.id, refresh.hash, later, now),
    ]);
    return { ...user, verify: verify.raw, reset: reset.raw, refresh: refresh.raw };
  }

  it("keeps the account but discards every credential of the squatter", async () => {
    const user = await squat();
    expect(await signIn({ sub: crypto.randomUUID(), email: user.email }))
      .toMatchObject({ status: 200, body: { user: { id: user.id, email_verified: true } } });
    const attempts: [string, unknown, number][] = [
      ["login", { email: user.email, password: "attacker password 123" }, 401],
      ["email/verify", { token: user.verify }, 400],
      ["password/reset", { token: user.reset, new_password: "attacker password 456" }, 400],
      ["refresh", { refresh_token: user.refresh }, 409],
    ];
    for (const [path, body, status] of attempts) {
      expect([path, (await api("POST", `/v1/auth/${path}`, { body })).status]).toEqual([path, status]);
    }
  });

  it("requires linking when the account is verified in the meantime", async () => {
    const user = await squat();
    const race = racing(() => service.verifyEmail(deps, user.verify));
    const token = await idToken({ sub: crypto.randomUUID(), email: user.email });
    await expect(service.federatedLogin(race, "google", input(token)))
      .rejects.toMatchObject({ status: 409, code: "account_link_required" });
    expect(await identities(user.id)).toEqual([]);
    const login = await api("POST", "/v1/auth/login", {
      body: { email: user.email, password: "attacker password 123" },
    });
    expect(login.status).toBe(200);
  });

  it("rolls back when the identity is taken in the meantime", async () => {
    const user = await squat();
    const sub = crypto.randomUUID();
    const race = racing(() => signIn({ sub, email: newPerson().email }));
    await expect(service.federatedLogin(race, "google", input(await idToken({ sub, email: user.email }))))
      .rejects.toMatchObject({ status: 409, code: "identity_in_use" });
    expect((await api("POST", "/v1/auth/email/verify", { body: { token: user.verify } })).status).toBe(200);
  });

  it("requires linking when the account already has another identity", async () => {
    const user = await squat();
    const other = { sub: crypto.randomUUID(), email: newPerson().email };
    expect((await link(user.token, withToken(await idToken(other)))).status).toBe(204);
    expect(await signIn({ sub: crypto.randomUUID(), email: user.email })).toMatchObject(LINK_REQUIRED);
  });
});

describe("linking", () => {
  it("links once, repeats idempotently, and then signs in", async () => {
    const user = await createUser();
    const person = newPerson();
    const body = withToken(await idToken({ ...person }));
    expect(await link(user.token, body)).toMatchObject({ status: 204, body: "" });
    expect((await link(user.token, body)).status).toBe(204);
    expect(await signIn(person)).toMatchObject({ status: 200, body: { user: { id: user.id, email: user.email } } });

    expect(await link(user.token, withToken(await idToken({ ...newPerson() }))))
      .toMatchObject(failure(409, "provider_already_linked", "an identity from this provider is already linked"));
    const stranger = await createUser();
    expect(await link(stranger.token, body)).toMatchObject(IDENTITY_IN_USE);
  });

  it("never links one identity to two accounts under concurrency", async () => {
    const users = await Promise.all([1, 2, 3].map(() => createUser()));
    const body = withToken(await idToken({ ...newPerson() }));
    const results = await Promise.all(users.map((user) => link(user.token, body)));
    const statuses = results.map((result) => result.status).sort();
    expect(statuses).toEqual([204, 409, 409]);
    expect((await Promise.all(users.map((user) => identities(user.id)))).flat()).toHaveLength(1);
  });

  it("requires a session", async () =>
    expect((await api("POST", "/v1/auth/link/google", { body: withToken("x") })).status).toBe(401));
});
