import type { Config } from "../config.ts";
import { guard, isGuardFailure, isUniqueViolation } from "../db.ts";
import { ApiError, type Context } from "../http.ts";
import { timestampFromMillis } from "../time.ts";
import { isValidEmail, normalizeEmail, validatePassword } from "./credentials.ts";
import { type FederatedIdentity, type FederatedInput, verifyIdentity } from "./federated.ts";
import { sendPasswordReset, sendVerification } from "./mailer.ts";
import { DUMMY_HASH, hashPassword, verifyPassword } from "./password.ts";
import { issueAccessToken, randomToken, tokenHash } from "./tokens.ts";

const VERIFICATION_TOKEN_TTL_MS = 24 * 3_600_000;
const PASSWORD_RESET_TTL_MS = 3_600_000;
const REFRESH_REUSE_GRACE_MS = 30_000;
/** Rows per table that one statement of an account deletion may delete. */
const DELETION_CHUNK_ROWS = 5000;

type Deps = Pick<Context, "env" | "config">;
type TokenKind = "verify_email" | "reset_password";

export interface User {
  id: string;
  email: string;
  email_verified: boolean;
  user_role: string;
}

export interface Session {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number;
  user: User;
}

interface UserRow {
  id: string;
  email: string;
  email_verified_at: string | null;
  user_role: string;
}

export async function register(deps: Deps, rawEmail: string, password: string): Promise<void> {
  const { DB } = deps.env;
  const email = normalizeEmail(rawEmail);
  if (!isValidEmail(email)) throw new ApiError(400, "invalid_email", "email address is invalid");
  validatePassword(password);
  const passwordHash = await hashPassword(password);
  const token = await randomToken();
  const id = crypto.randomUUID();
  const now = Date.now();
  try {
    await DB.batch([
      insertUser(DB, id, email, false, now),
      storePassword(DB, id, passwordHash, now),
      insertOneTimeToken(DB, id, "verify_email", token.hash, now),
    ]);
  } catch (error) {
    if (!isUniqueViolation(error, "users.email")) throw error;
    throw new ApiError(409, "email_in_use", "an account already exists for this email");
  }
  try {
    await sendVerification(deps, email, token.raw);
  } catch (error) {
    console.error({ message: "verification_email_failed", error: String(error) });
    throw new ApiError(503, "email_delivery_failed", "account created, but verification email could not be sent");
  }
}

export async function resendVerification(deps: Deps, rawEmail: string): Promise<void> {
  const { DB } = deps.env;
  const user = await findUserByEmail(DB, normalizeEmail(rawEmail));
  if (!user || user.email_verified_at !== null) return;
  await sendVerification(deps, user.email, await replaceOneTimeToken(DB, user.id, "verify_email"));
}

export async function verifyEmail(deps: Deps, rawToken: string): Promise<Session> {
  return consumeOneTimeToken(deps, rawToken, "verify_email", () => []);
}

export async function login(deps: Deps, rawEmail: string, password: string): Promise<Session> {
  const { DB } = deps.env;
  const row = await DB.prepare(
    `SELECT u.id, u.email, u.email_verified_at, u.user_role, p.password_hash
     FROM users u JOIN password_credentials p ON p.user_id = u.id
     WHERE u.email = ?`,
  ).bind(normalizeEmail(rawEmail)).first<UserRow & { password_hash: string }>();
  const valid = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !valid) throw invalidCredentials("email or password is incorrect");
  if (row.email_verified_at === null) {
    throw new ApiError(403, "email_not_verified", "verify your email before signing in");
  }
  const { session, insert } = await newSession(deps, toUser(row), Date.now());
  try {
    await DB.batch([passwordUnchanged(DB, row.id, row.password_hash), insert]);
  } catch (error) {
    if (isGuardFailure(error)) throw invalidCredentials("email or password is incorrect");
    throw error;
  }
  return session;
}

/**
 * Rotates a refresh token. The decision is made inside one batch, so a
 * concurrent revocation either stops the new token or also revokes it.
 */
export async function refresh({ env, config }: Deps, rawToken: string): Promise<Session> {
  const presented = await tokenHash(rawToken);
  const next = await randomToken();
  const millis = Date.now();
  const now = timestampFromMillis(millis);
  // A retry shortly after rotation (lost response, concurrent refresh) is not theft.
  const graceStart = timestampFromMillis(millis - REFRESH_REUSE_GRACE_MS);
  const [minted, , , found] = await env.DB.batch<UserRow & { revoked_at: string | null }>([
    env.DB.prepare(
      `INSERT INTO refresh_tokens (id, family_id, user_id, token_hash, expires_at, created_at)
       SELECT ?1, family_id, user_id, ?2, ?3, ?4 FROM refresh_tokens
       WHERE token_hash = ?5 AND revoked_at IS NULL AND expires_at > ?4 AND (used_at IS NULL OR used_at >= ?6)
       RETURNING id`,
    ).bind(
      crypto.randomUUID(), next.hash, timestampFromMillis(millis + config.refreshTokenTTL), now, presented, graceStart,
    ),
    env.DB.prepare(
      `UPDATE refresh_tokens SET used_at = ?1
       WHERE token_hash = ?2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?1`,
    ).bind(now, presented),
    env.DB.prepare(
      `UPDATE refresh_tokens SET revoked_at = ?1
       WHERE revoked_at IS NULL AND family_id = (
         SELECT family_id FROM refresh_tokens
         WHERE token_hash = ?2 AND (
           revoked_at IS NOT NULL OR used_at < ?3 OR (used_at IS NOT NULL AND expires_at <= ?1)
         )
       )`,
    ).bind(now, presented, graceStart),
    env.DB.prepare(
      `SELECT u.id, u.email, u.email_verified_at, u.user_role, r.revoked_at
       FROM refresh_tokens r JOIN users u ON u.id = r.user_id WHERE r.token_hash = ?`,
    ).bind(presented),
  ]);
  const row = found!.results[0];
  if (row && minted!.results.length > 0) return sessionFor(config, toUser(row), next.raw, millis);
  if (row && row.revoked_at !== null) {
    throw new ApiError(409, "refresh_token_reused", "refresh token reuse detected; sign in again");
  }
  throw new ApiError(401, "invalid_refresh_token", "refresh token is invalid or expired");
}

export async function logout({ env }: Deps, rawToken: string): Promise<void> {
  await env.DB.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
    .bind(timestampFromMillis(Date.now()), await tokenHash(rawToken)).run();
}

export async function forgotPassword(deps: Deps, rawEmail: string): Promise<void> {
  const { DB } = deps.env;
  const user = await findUserByEmail(DB, normalizeEmail(rawEmail));
  if (!user) return;
  await sendPasswordReset(deps, user.email, await replaceOneTimeToken(DB, user.id, "reset_password"));
}

export async function resetPassword(deps: Deps, rawToken: string, newPassword: string): Promise<Session> {
  validatePassword(newPassword);
  const passwordHash = await hashPassword(newPassword);
  return consumeOneTimeToken(deps, rawToken, "reset_password", (userId, now) => [
    storePassword(deps.env.DB, userId, passwordHash, now),
    revokeRefreshTokens(deps.env.DB, userId, now),
  ]);
}

export async function federatedLogin(deps: Deps, provider: string, input: FederatedInput): Promise<Session> {
  const { DB } = deps.env;
  const identity = await verifyIdentity(deps.config, provider, input);
  const linked = await findUserByIdentity(DB, provider, identity.subject);
  if (linked) {
    const { session, insert } = await newSession(deps, toUser(linked), Date.now());
    await insert.run();
    return session;
  }
  const existing = await findUserByEmail(DB, identity.email);
  if (existing) {
    if (existing.email_verified_at !== null) throw accountLinkRequired();
    return claimUnverifiedAccount(deps, existing, provider, identity);
  }

  const now = Date.now();
  const user = { id: crypto.randomUUID(), email: identity.email, email_verified: true, user_role: "user" };
  const { session, insert } = await newSession(deps, user, now);
  try {
    await DB.batch([
      insertUser(DB, user.id, user.email, true, now),
      insertIdentity(DB, user.id, provider, identity, now),
      insert,
    ]);
  } catch (error) {
    if (isUniqueViolation(error, "users.email")) throw accountLinkRequired();
    if (isUniqueViolation(error, "identities.")) throw identityInUse();
    throw error;
  }
  return session;
}

/**
 * Hands an unverified email account to the verified provider identity.
 * Unverified accounts cannot sync, so nothing is exposed; the unproven password
 * and any outstanding tokens are discarded.
 */
async function claimUnverifiedAccount(
  deps: Deps, account: UserRow, provider: string, identity: FederatedIdentity,
): Promise<Session> {
  const { DB } = deps.env;
  const now = Date.now();
  const { session, insert } = await newSession(deps, { ...toUser(account), email_verified: true }, now);
  try {
    await DB.batch([
      guard(
        DB,
        `EXISTS (SELECT 1 FROM users WHERE id = ?1 AND email_verified_at IS NULL)
         AND NOT EXISTS (SELECT 1 FROM identities WHERE user_id = ?1)`,
        account.id,
      ),
      DB.prepare("DELETE FROM password_credentials WHERE user_id = ?").bind(account.id),
      revokeRefreshTokens(DB, account.id, now),
      invalidateOneTimeTokens(DB, account.id, "verify_email", now),
      invalidateOneTimeTokens(DB, account.id, "reset_password", now),
      markEmailVerified(DB, account.id, now),
      insertIdentity(DB, account.id, provider, identity, now),
      insert,
    ]);
  } catch (error) {
    if (isGuardFailure(error)) throw accountLinkRequired();
    if (isUniqueViolation(error, "identities.")) throw identityInUse();
    throw error;
  }
  return session;
}

export async function linkFederated(
  { env, config }: Deps, userId: string, provider: string, input: FederatedInput,
): Promise<void> {
  const identity = await verifyIdentity(config, provider, input);
  const linked = await findUserByIdentity(env.DB, provider, identity.subject);
  if (linked?.id === userId) return;
  if (linked) throw identityInUse();
  try {
    await insertIdentity(env.DB, userId, provider, identity, Date.now()).run();
  } catch (error) {
    if (!isUniqueViolation(error, "identities.")) throw error;
    throw new ApiError(409, "provider_already_linked", "an identity from this provider is already linked");
  }
}

export async function changePassword(
  { env }: Deps, userId: string, currentPassword: string, newPassword: string,
): Promise<void> {
  const currentHash = await env.DB.prepare("SELECT password_hash FROM password_credentials WHERE user_id = ?")
    .bind(userId).first<string>("password_hash");
  if (currentHash === null) {
    throw new ApiError(409, "password_not_set", "this account has no password; use password reset to create one");
  }
  if (currentPassword === "" || !await verifyPassword(currentPassword, currentHash)) {
    throw invalidCredentials("incorrect current password");
  }
  validatePassword(newPassword);
  const passwordHash = await hashPassword(newPassword);
  const now = Date.now();
  try {
    await env.DB.batch([
      passwordUnchanged(env.DB, userId, currentHash),
      storePassword(env.DB, userId, passwordHash, now),
      revokeRefreshTokens(env.DB, userId, now),
    ]);
  } catch (error) {
    if (isGuardFailure(error)) throw invalidCredentials("incorrect current password");
    throw error;
  }
}

/**
 * Every other table references users with ON DELETE CASCADE, but D1 cannot
 * delete hundreds of thousands of rows in one statement. So the large tables are
 * first cut down to one chunk. If that is interrupted, the account still works
 * and the deletion can be repeated: as in retention, pruned_before is raised
 * before changes go, and the newest change stays to keep the log's cursors valid.
 */
export async function deleteAccount({ env }: Deps, userId: string): Promise<void> {
  const { DB } = env;
  const cutDown = [
    DB.prepare(
      `UPDATE users SET sync_revision = sync_revision + 1, pruned_before = max(
         pruned_before, coalesce((SELECT max(change_id) FROM change_log WHERE user_id = ?1), 0)
       ) WHERE id = ?1`,
    ).bind(userId),
    DB.prepare(
      `DELETE FROM change_log WHERE change_id IN (
         SELECT change_id FROM change_log
         WHERE user_id = ?1 AND change_id < (SELECT pruned_before FROM users WHERE id = ?1) LIMIT ?2
       )`,
    ).bind(userId, DELETION_CHUNK_ROWS),
    DB.prepare(
      `DELETE FROM processed_mutations WHERE (user_id, device_id, mutation_id) IN (
         SELECT user_id, device_id, mutation_id FROM processed_mutations WHERE user_id = ?1 LIMIT ?2
       )`,
    ).bind(userId, DELETION_CHUNK_ROWS),
    // The last chunk of solves goes together with the user, so all but the largest accounts lose them atomically.
    DB.prepare(
      `DELETE FROM solves WHERE user_id = ?1 AND id IN (
         SELECT id FROM solves WHERE user_id = ?1 ORDER BY id LIMIT ?2 OFFSET ?2
       )`,
    ).bind(userId, DELETION_CHUNK_ROWS),
  ];
  let results: D1Result[];
  do {
    results = await DB.batch(cutDown);
  } while (results.some(({ meta }) => meta.changes >= DELETION_CHUNK_ROWS));
  await DB.prepare("DELETE FROM users WHERE id = ?").bind(userId).run();
}

export async function getUser({ env }: Deps, userId: string): Promise<User> {
  const row = await env.DB.prepare("SELECT id, email, email_verified_at, user_role FROM users WHERE id = ?")
    .bind(userId).first<UserRow>();
  if (!row) throw new Error("the account of a valid access token no longer exists");
  return toUser(row);
}

/** Redeems an emailed token, which proves the address, together with `effects` and a new session. */
async function consumeOneTimeToken(
  deps: Deps, rawToken: string, kind: TokenKind, effects: (userId: string, now: number) => D1PreparedStatement[],
): Promise<Session> {
  const { DB } = deps.env;
  const hash = await tokenHash(rawToken);
  const now = Date.now();
  const usable = "token_hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ?";
  const usableParams = [hash, kind, timestampFromMillis(now)];
  const row = await DB.prepare(
    `SELECT id, email, email_verified_at, user_role FROM users
     WHERE id = (SELECT user_id FROM one_time_tokens WHERE ${usable})`,
  ).bind(...usableParams).first<UserRow>();
  if (!row) throw invalidOneTimeToken();
  const { session, insert } = await newSession(deps, { ...toUser(row), email_verified: true }, now);
  try {
    await DB.batch([
      guard(DB, `EXISTS (SELECT 1 FROM one_time_tokens WHERE ${usable})`, ...usableParams),
      DB.prepare("UPDATE one_time_tokens SET used_at = ? WHERE token_hash = ?").bind(timestampFromMillis(now), hash),
      markEmailVerified(DB, row.id, now),
      ...effects(row.id, now),
      insert,
    ]);
  } catch (error) {
    if (isGuardFailure(error)) throw invalidOneTimeToken();
    throw error;
  }
  return session;
}

/** Creates a session in a new token family. It becomes valid once `insert` has run. */
async function newSession(
  { env, config }: Deps, user: User, now: number,
): Promise<{ session: Session; insert: D1PreparedStatement }> {
  const token = await randomToken();
  const insert = env.DB.prepare(
    "INSERT INTO refresh_tokens (id, family_id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(
    crypto.randomUUID(), crypto.randomUUID(), user.id, token.hash,
    timestampFromMillis(now + config.refreshTokenTTL), timestampFromMillis(now),
  );
  return { session: await sessionFor(config, user, token.raw, now), insert };
}

async function sessionFor(config: Config, user: User, refreshToken: string, now: number): Promise<Session> {
  const principal = { userId: user.id, emailVerified: user.email_verified, role: user.user_role };
  return {
    access_token: await issueAccessToken(config, principal, now),
    refresh_token: refreshToken,
    token_type: "Bearer",
    expires_in: Math.floor(config.accessTokenTTL / 1000),
    user,
  };
}

/** Invalidates earlier tokens of this kind, so that only the latest emailed link works. */
async function replaceOneTimeToken(db: D1Database, userId: string, kind: TokenKind): Promise<string> {
  const token = await randomToken();
  const now = Date.now();
  await db.batch([
    invalidateOneTimeTokens(db, userId, kind, now),
    insertOneTimeToken(db, userId, kind, token.hash, now),
  ]);
  return token.raw;
}

function findUserByEmail(db: D1Database, email: string): Promise<UserRow | null> {
  return db.prepare("SELECT id, email, email_verified_at, user_role FROM users WHERE email = ?")
    .bind(email).first<UserRow>();
}

function findUserByIdentity(db: D1Database, provider: string, subject: string): Promise<UserRow | null> {
  return db.prepare(
    `SELECT u.id, u.email, u.email_verified_at, u.user_role
     FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.subject = ?`,
  ).bind(provider, subject).first<UserRow>();
}

function insertUser(db: D1Database, id: string, email: string, verified: boolean, now: number): D1PreparedStatement {
  const timestamp = timestampFromMillis(now);
  return db.prepare("INSERT INTO users (id, email, email_verified_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
    .bind(id, email, verified ? timestamp : null, timestamp, timestamp);
}

function insertIdentity(
  db: D1Database, userId: string, provider: string, identity: FederatedIdentity, now: number,
): D1PreparedStatement {
  return db.prepare(
    "INSERT INTO identities (id, user_id, provider, subject, email, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), userId, provider, identity.subject, identity.email, timestampFromMillis(now));
}

function insertOneTimeToken(
  db: D1Database, userId: string, kind: TokenKind, hash: string, now: number,
): D1PreparedStatement {
  const ttl = kind === "verify_email" ? VERIFICATION_TOKEN_TTL_MS : PASSWORD_RESET_TTL_MS;
  return db.prepare(
    "INSERT INTO one_time_tokens (id, user_id, kind, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(crypto.randomUUID(), userId, kind, hash, timestampFromMillis(now + ttl), timestampFromMillis(now));
}

function invalidateOneTimeTokens(db: D1Database, userId: string, kind: TokenKind, now: number): D1PreparedStatement {
  return db.prepare("UPDATE one_time_tokens SET used_at = ? WHERE user_id = ? AND kind = ? AND used_at IS NULL")
    .bind(timestampFromMillis(now), userId, kind);
}

function markEmailVerified(db: D1Database, userId: string, now: number): D1PreparedStatement {
  return db.prepare(
    "UPDATE users SET email_verified_at = COALESCE(email_verified_at, ?1), updated_at = ?1 WHERE id = ?2",
  ).bind(timestampFromMillis(now), userId);
}

function storePassword(db: D1Database, userId: string, passwordHash: string, now: number): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO password_credentials (user_id, password_hash, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET password_hash = excluded.password_hash, updated_at = excluded.updated_at`,
  ).bind(userId, passwordHash, timestampFromMillis(now));
}

/** Guards against a password change or removal while the old password was being verified. */
function passwordUnchanged(db: D1Database, userId: string, passwordHash: string): D1PreparedStatement {
  return guard(
    db, "EXISTS (SELECT 1 FROM password_credentials WHERE user_id = ? AND password_hash = ?)", userId, passwordHash,
  );
}

function revokeRefreshTokens(db: D1Database, userId: string, now: number): D1PreparedStatement {
  return db.prepare("UPDATE refresh_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
    .bind(timestampFromMillis(now), userId);
}

function toUser(row: UserRow): User {
  return { id: row.id, email: row.email, email_verified: row.email_verified_at !== null, user_role: row.user_role };
}

function invalidCredentials(message: string): ApiError {
  return new ApiError(401, "invalid_credentials", message);
}

function invalidOneTimeToken(): ApiError {
  return new ApiError(400, "invalid_token", "token is invalid or expired");
}

function accountLinkRequired(): ApiError {
  return new ApiError(409, "account_link_required", "sign in to the existing account, then link this provider");
}

function identityInUse(): ApiError {
  return new ApiError(409, "identity_in_use", "this identity belongs to another account");
}
