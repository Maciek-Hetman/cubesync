# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

CubeSync is the synchronization API of CubeTimer. It lets logged-in users keep solves and sessions consistent across Android, iOS, macOS, and web clients, with every client remaining fully usable offline. The server is a replication target and restore source, never a requirement for timing solves.

Stack: one Cloudflare Worker in TypeScript without a web framework, D1 (SQLite), Cloudflare Email Service for email. Runtime dependencies are only `jose` (JWT, JWKS) and `argon2id` (WASM). Node is used for tooling only; `src/` runs in workerd.

## Commands

```bash
npm ci
cp .dev.vars.example .dev.vars   # local settings; emailed links are logged instead of sent
npm run db:migrate:local
npm run dev                      # http://127.0.0.1:8787

npm test                         # all tests; one: npx vitest run test/sync.test.ts -t "name"
npm run typecheck
npm run generate                 # after editing wrangler.jsonc, .dev.vars.example or api/openapi.yaml
npm run create-admin -- --local  # interactive; --remote for production
npx wrangler deploy --dry-run    # bundle without deploying
```

`npm run generate` writes `worker-configuration.d.ts` (the `Env` type) and `src/openapi.gen.ts`. Both are committed, and CI fails when they are stale. `scripts/` runs in plain Node (>= 22.18, which strips types) and is not covered by `tsconfig.json`.

## Architecture

**Request path**: `src/index.ts` (`fetch` and `scheduled`) → `src/app.ts` (config, routing, auth, rate limit, CORS and security headers, logging, error responses) → route tables in `src/routes.ts`, `src/{auth,sync,admin}/routes.ts`, `src/sync/{history,stats}.ts` → services. A route is data: method, path, `auth` (`user`, `verified`, or `admin`), and `rateLimited`. Handlers throw `ApiError(status, code, message)`; anything else becomes a 500 with the route's `failureMessage`. `api/openapi.yaml` is the source of truth for the wire contract.

**Decoding** (`src/http.ts`): bodies are capped at 2 MB, unknown fields are rejected, and a missing or null field reads as its zero value, so services must validate required fields. Length limits are in UTF-8 bytes (`byteLength`).

**Config** (`src/config.ts`): parsed from `env` on every request. Every `APP_ENV` except `development` demands a strong `JWT_SECRET` and forbids `LOG_ONE_TIME_LINKS`. An invalid configuration makes every request a 500.

### Database rules

- **There are no interactive transactions.** `db.batch([...])` is the only atomic unit. Never read, decide in JavaScript, and write without protecting the decision: either express it in the SQL of the batch itself (see `refresh` in `src/auth/service.ts`), or put `guard(db, condition, ...)` first in the batch. `guard` violates a CHECK on the always-empty `tx_guard` table when the condition no longer holds, which rolls the whole batch back. Detect that with `isGuardFailure`. Unique constraints are the other safeguard (`isUniqueViolation`).
- **Bulk values travel as one JSON parameter**: `json_each(?)` for reads, `jsonChunks` for writes. D1 allows 100 bound parameters and 100 KB of SQL per statement, 2 MB per value, and only a few terms in a compound SELECT.
- Always bind values. Never interpolate data into SQL.
- **Timestamps are fixed-width UTC text** with microseconds, `YYYY-MM-DDTHH:MM:SS.ffffffZ`, so text order is time order. Create them with `timestampFromMillis` or `parseTimestamp`, and pass them through `formatTimestamp` for the API. Never store another format or use SQLite's `datetime()`. `change_log.payload` and `processed_mutations.outcome` hold finished API JSON, which must not be formatted again.
- UUIDs are lowercase text (`parseUUID` normalizes; iOS sends uppercase). Token hashes are lowercase hex SHA-256.
- `change_log` uses AUTOINCREMENT because its ids are client cursors: an id must never be reused, not even after pruning. Ids start at 1,000,000,001, and the clients rely on it: they take a lower nonzero cursor as proof that an account was lost with the former server. Never number changes below that.
- Every session, solve, device, mutation, and change row is scoped by the authenticated user id. There is no cross-user query path outside the admin statistics.
- Migrations in `migrations/` run before the new code is deployed, so they must be compatible with the previous version. Never edit one that has been applied.

### Auth (`src/auth`)

- Passwords are Argon2id PHC strings, hashed synchronously by one WASM instance per isolate. Unknown emails are checked against a dummy hash so that they take equally long. `credentials.ts` holds the rules shared with `scripts/create-admin.ts` and must stay importable from plain Node: no WASM, no Workers APIs.
- Access tokens are HS256 JWTs whose issuer is `PUBLIC_URL`. Refresh tokens are opaque and rotate within a `family_id`. Reusing one within 30 seconds counts as a retry; later reuse revokes the family.
- Changing or resetting a password revokes all refresh tokens. Login and password change guard on the password hash they verified.
- Google is the only identity provider. A Google login never joins a *verified* account by email (409 `account_link_required`); linking needs the authenticated endpoint. It does take over an *unverified* account, discarding that account's password and tokens.
- Deleting an account first cuts its large tables down in chunks, because D1 cannot cascade over hundreds of thousands of rows in one statement. The account must stay consistent after every chunk.
- The rate limiter binding is keyed by client address (IPv6: its /64) on public routes and by user on authenticated ones, approximate, and counted per Cloudflare location.

### Sync (`src/sync`)

`service.ts` does the database work and `mutations.ts` decides in memory. A push:

1. reads, in one batch, `users.sync_revision`, recorded outcomes, and the affected rows;
2. applies the mutations in a fixed order, sessions before solves;
3. writes everything and selects the page of changes in one batch, guarded by an unchanged `sync_revision`, which the batch also increments.

If another push of that user committed in between, the guard fails and all steps are repeated with backoff. `sync_revision` is thus an optimistic per-user lock; every new write to synchronized tables must go through it. A request without mutations skips it.

- A mismatched `base_version` yields `conflict` and is never resolved by the server. A solve that names a missing session is `rejected` on its own.
- Outcomes are recorded per device and mutation id in `processed_mutations`, and a replay returns the recorded one.
- Deletes are tombstones with a new version. Deleting an already deleted entity at its current version is `accepted` without a change.
- Devices are written only when something changed or `last_seen_at` is an hour old, so an idle pull writes nothing.
- `X-Sync-Protocol: 2` selects smaller delete and conflict payloads.
- `snapshot.ts` serves bootstrap and recovery. Its cursor is fixed on the first page.
- `retention.ts` prunes changes that every active device has acknowledged. It raises `users.pruned_before` first and deletes only below that mark. `CURSOR_EXPIRED` in `service.ts` rejects every cursor below the mark, `0` included, because the released clients start new devices at cursor `0` and use the snapshot only after a `cursor_expired`. It also rejects cursors outside the user's log. Never delete a change without raising the mark, or clients will silently miss changes.

See [docs/sync-protocol.md](docs/sync-protocol.md) for the client-facing protocol.

### Telemetry (`src/admin/telemetry.ts`)

Request and error events go to bounded buffers in the isolate and are written in one batch by a delayed `waitUntil`. A request never waits for telemetry, and an isolate that is evicted loses at most a few seconds of it. The buffers are shared between requests, so they hold plain data only: `env`, `ctx`, and promises of one request must not be used by another.

The hourly cron runs retention and telemetry cleanup. Every step runs even when another fails, and any failure marks the run as failed.

## Tests

Tests in `test/` run inside workerd through `@cloudflare/vitest-plugin`, against a local D1 with the real migrations (`test/setup.ts`). Storage is shared by the tests of a file, so create fresh users with `createUser()` and do not assume empty tables. `api()` in `test/helpers.ts` calls the Worker over HTTP with a new client address each time, which keeps the rate limiter out of the way.

Races are tested deterministically by running the competing operation right before the write batch: `racing` in `test/auth-support.ts`, `interceptBatches` in `test/sync-helpers.ts`. Any change to a guarded batch needs such a test.

## Operations

[docs/deployment.md](docs/deployment.md) covers setup, releases, and backups. [docs/AUDIT_REPORT.md](docs/AUDIT_REPORT.md) is a historical audit of the former Go implementation.
