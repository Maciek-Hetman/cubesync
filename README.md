# CubeSync

A small synchronization API for CubeTimer. Signed-in users keep solves and sessions consistent across Android, iOS, macOS, and web clients, while every client remains fully usable offline.

## Stack

- Cloudflare Workers, TypeScript without a web framework
- Cloudflare D1 (SQLite)
- Email/password (Argon2id) and Google authentication, email through Resend
- OpenAPI 3.1 contract with generated types
- Vitest, running inside the Workers runtime

There is nothing else to operate: no server, no container, no separate cache or identity service.

## Local development

Requires Node.js 22.18 or newer. No Cloudflare account is needed; D1 and the rate limiter run locally.

```bash
npm ci
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

The API listens on `http://127.0.0.1:8787`:

```bash
curl http://127.0.0.1:8787/health/ready
```

With the example settings no email is sent: verification and password reset links are printed in the `npm run dev` output.

| Command | Purpose |
| --- | --- |
| `npm test` | run all tests |
| `npm run typecheck` | check types |
| `npm run generate` | regenerate `worker-configuration.d.ts` and `src/openapi.gen.ts` |
| `npm run create-admin -- --local` | create an admin account in the local database |

Generated files are committed, and CI fails when they are out of date.

## API

The source of truth is [`api/openapi.yaml`](api/openapi.yaml). Main endpoints:

- `POST /v1/auth/register`, `/v1/auth/email/verify`, `/v1/auth/login`, `/v1/auth/refresh`
- `POST /v1/auth/federated/google`, `POST /v1/auth/link/google`
- `GET /v1/me`
- `POST /v1/sync`, `POST /v1/snapshot`
- `GET /v1/sessions`, `GET /v1/stats`
- `GET /v1/admin/stats/overview`, `/requests`, `/errors`

See [`docs/sync-protocol.md`](docs/sync-protocol.md) for the client algorithm, retries, conflicts, and the CubeTimer enum mapping.

Access tokens are short-lived HMAC-signed JWTs. Refresh tokens are opaque, stored only as hashes, rotated on use, and revoked as a family when reuse is detected.

## Configuration

Plain settings are `vars` in [`wrangler.jsonc`](wrangler.jsonc). Secrets are set with `npx wrangler secret put <NAME>` and never committed. Local overrides of both live in `.dev.vars`.

| Name | Meaning |
| --- | --- |
| `APP_ENV` | `production` enforces a strong `JWT_SECRET` and forbids `LOG_ONE_TIME_LINKS` |
| `PUBLIC_URL` | public URL of this API; also the issuer of access tokens |
| `CLIENT_URL` | web app or deep link that receives verification and reset tokens |
| `ALLOWED_ORIGINS` | comma-separated CORS origins |
| `GOOGLE_CLIENT_IDS` | comma-separated accepted Google token audiences |
| `EMAIL_FROM` | sender address, on a domain verified at Resend |
| `LOG_ONE_TIME_LINKS` | development only: log emailed links when there is no `RESEND_API_KEY` |
| `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL` | durations such as `15m` and `720h` |
| `MAX_SYNC_MUTATIONS`, `MAX_SYNC_CHANGES`, `MAX_SYNC_RESPONSE_BYTES` | limits of one sync request |
| `INACTIVE_DEVICE_WINDOW` | a device unseen for this long no longer holds back pruning of the change log |
| `JWT_SECRET` (secret) | at least 32 bytes: `openssl rand -base64 48` |
| `RESEND_API_KEY` (secret) | Resend API key |
| `GOOGLE_CLIENT_SECRET` (secret) | only needed when a confidential Google client sends authorization codes |

### Email and password

New email accounts must verify their address before they can synchronize. The client extracts the token from the emailed link and submits it to the API. The API deliberately does not accept tokens through `GET`, so link prefetchers cannot consume them.

### Google

Put every accepted token audience in `GOOGLE_CLIENT_IDS`. Native apps normally request an ID token for a server or web client ID. A nonce is required: the client sends the value it also placed in the provider token's `nonce` claim.

Accounts are never merged into a verified account merely because Google reports the same email. Sign in to the existing account and call the linking endpoint instead.

### Admin accounts

The statistics endpoints require `user_role = admin`. No HTTP endpoint grants that role. Create an admin with:

```bash
npm run create-admin -- --remote
```

The command asks for an email and a password on the terminal, hashes the password locally, and writes the account through Wrangler. It accepts no credentials as flags or environment variables and never changes an existing account.

## Deployment

[`docs/deployment.md`](docs/deployment.md) covers the first deployment, the move from the former VPS installation, releases, backups, and rollback. Pushing a `v*` tag tests, migrates, and deploys through [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml).

The **Workers Paid plan is required**: hashing one password takes far more CPU time than the free plan allows per request.

## Data ownership and privacy

Every session, solve, device, mutation, and change-log query is scoped by the authenticated user ID. The service stores solve history and account email addresses; operators should publish a privacy policy before distributing clients.
