# Deployment

CubeSync runs as one Cloudflare Worker (`cubesync`) with one D1 database. This guide covers setting that up and operating it afterwards.

Run all commands from a checkout of this repository after `npm ci`, with Node.js 22.18 or newer. `npx wrangler login` signs you in.

## Prerequisites

- **The Workers Paid plan.** It is required. The free plan allows 10 ms of CPU time per request, and hashing one password with Argon2id takes far more. It also sends email only to addresses verified in the account. If the Worker was deployed before the upgrade, deploy it again afterwards.
- **`cubetimer.dev` as an active zone in the same Cloudflare account.** A Worker's custom domain only works there. The API is served at `https://api.cubetimer.dev`.
- **`mail.cubetimer.dev` onboarded to Cloudflare Email Sending**, which adds the DNS records to the zone itself:

  ```bash
  npx wrangler email sending enable mail.cubetimer.dev
  ```

  Then turn off **Enable email preview** in the domain's settings (Compute > Email Service > Email Sending). It is on by default and keeps the sent messages, with their verification and password reset links, readable in the dashboard for about a week.
- **The web app at `https://cubetimer.dev`**, deployed from the [CubeTimer-web](https://github.com/Maciek-Hetman/cubetimer-web/blob/main/docs/deployment.md) repository. Verification and password reset emails link to `CLIENT_URL/verify-email` and `CLIENT_URL/reset-password`, so nobody can finish registering by email without it.

## The former domain

The former server ran at `cubetimer.cc`, and its database is lost. Released apps still call `api.cubetimer.cc`. While that hostname is unreachable they work offline and keep every solve visible, so users can update at any time. An updated app calls `api.cubetimer.dev`, which rejects its old session, and it then keeps the solves as guest data until the next sign-in uploads them. See [Another account or a reset server](sync-protocol.md#another-account-or-a-reset-server).

- **Never connect `api.cubetimer.cc` to this Worker.** It would reject the sessions of apps that are not updated yet, and those sign the user out and hide the solves.
- **Delete the DNS records of `cubetimer.cc`, `www`, and `api` that point to the former server, but keep the domain registered.** Whoever gets that IP address or the domain next would receive what clients and browsers send there, including tokens.
- **Web users have their solves in the browser storage of `https://cubetimer.cc`**, which `https://cubetimer.dev` cannot read. To let them upload those solves, serve the web app at the old address too. Its deployment guide describes how. This Worker must then allow both origins: `"ALLOWED_ORIGINS": "https://cubetimer.dev,https://cubetimer.cc"`.

## First deployment

1. The database `cubesync` exists in Western Europe, and `wrangler.jsonc` has its id. To deploy to another account, create one there and replace the id. `--jurisdiction eu` instead of `--location` guarantees that the data stays in the EU; neither can be changed later.

   ```bash
   npx wrangler d1 create cubesync --location weur
   ```

2. Check `vars` in `wrangler.jsonc`. `GOOGLE_CLIENT_IDS` is empty in the repository and must be filled in if Google sign-in is used. After any change to `vars`, run `npm run generate` and commit `worker-configuration.d.ts` too, or CI fails.

3. Create the tables and deploy:

   ```bash
   npm run db:migrate:remote
   npm run deploy
   npx wrangler d1 execute DB --remote --command "SELECT seq FROM sqlite_sequence WHERE name = 'change_log'"
   ```

   The last command must print 1000000000. That is how cursors of the former server are recognized. Creating the certificate of `api.cubetimer.dev` can take a few minutes.

4. Set the secrets. Each command prompts for the value. Until `JWT_SECRET` is set, every request is answered with 500. Generate its value with the first command.

   ```bash
   openssl rand -base64 48
   npx wrangler secret put JWT_SECRET
   ```

   A confidential Google client also needs `GOOGLE_CLIENT_SECRET`.

5. Check the result. The first command must print `{"status":"ready"}`. Then watch a real client register and synchronize. If the native apps are refused before their requests reach the Worker, look for a bot protection feature of the zone and exclude `api.cubetimer.dev` from it.

   ```bash
   curl https://api.cubetimer.dev/health/ready
   npx wrangler tail
   ```

6. Create an admin account, if you want one: `npm run create-admin -- --remote`.

Afterwards, delete the repository secrets `DEPLOY_HOST`, `DEPLOY_USER`, and `DEPLOY_SSH_KEY`, which belonged to the former server.

## Releases

Pushing a `v*` tag runs the checks, applies new migrations, and deploys. The workflow needs two repository secrets:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`: create it from the "Edit Cloudflare Workers" template, add *Account > D1 > Edit*, and restrict it to this account and zone.

Migrations run while the previous version is still serving, so each one must be compatible with the code before it. Add columns or tables first and remove old ones in a later release.

To undo a release:

```bash
npx wrangler rollback
```

This restores the previous code together with its variables and secrets, but not the database.

## Backups

D1 records every change (Time Travel). On the paid plan the database can be restored to any minute of the last 30 days:

```bash
npx wrangler d1 time-travel info DB --timestamp=2026-12-01T12:00:00Z
npx wrangler d1 time-travel restore DB --timestamp=2026-12-01T12:00:00Z
```

A restore overwrites the database in place, and it prints a bookmark that undoes it. Changes made after the chosen time then exist only on the devices that hold them.

The numbering of changes goes back as well, but clients have already seen the later numbers and would skip new changes that reuse them. So:

1. Keep clients out. Every request is answered with 500 while the secret is missing.

   ```bash
   npx wrangler secret delete JWT_SECRET
   ```

2. Note the current number:

   ```bash
   npx wrangler d1 execute DB --remote --command "SELECT seq FROM sqlite_sequence WHERE name = 'change_log'"
   ```

3. Restore as shown above, then apply the migrations that are newer than the restored data:

   ```bash
   npm run db:migrate:remote
   ```

4. Put the noted number back:

   ```bash
   npx wrangler d1 execute DB --remote --command "UPDATE sqlite_sequence SET seq = <noted number> WHERE name = 'change_log'"
   ```

5. Let clients in again with `npx wrangler secret put JWT_SECRET`. A new value is fine.

Time Travel does not help if the database or the account is lost, so also keep exports elsewhere. An export blocks other requests while it runs and contains password hashes:

```bash
umask 077
mkdir -p ~/backups
npx wrangler d1 export DB --remote --output ~/backups/cubesync-$(date -u +%F).sql
```

An export contains the schema, so load it into a new, empty database without applying migrations first.

## Operations

- **Logs:** `npx wrangler tail`, or the Worker's Observability page in the dashboard. Log entries are JSON with a `message` such as `http_request`, `request_failed`, or `verification_email_failed`.
- **Placement:** the Worker runs near the database, which `placement` in `wrangler.jsonc` pins to London. Change it when the database moves; `npx wrangler d1 execute DB --remote --json --command "SELECT 1"` reports the data center as `served_by_colo`.
- **Maintenance:** a cron trigger runs hourly and prunes acknowledged changes, old mutation outcomes, expired tokens, and old telemetry. A failed run is marked as failed on the Worker's cron events page.
- **Rate limit:** the unauthenticated auth endpoints allow about 10 requests per minute and client address (IPv6: per /64 network), changing a password and linking Google about 10 per minute and user. The limit is approximate and counted separately in each Cloudflare location.
- **Rotating `JWT_SECRET`:** `npx wrangler secret put JWT_SECRET`. Nobody is signed out; clients get new access tokens with their refresh tokens.

| Symptom | Cause |
| --- | --- |
| every request returns 500 | invalid configuration; `configuration_error` in the logs lists every problem |
| `/health/ready` returns 503 | the database is unreachable or migrations have not been applied |
| sign-in fails and the logs show an exceeded CPU limit | the account is on the free plan, or the Worker was not deployed again after upgrading |
| 503 `email_delivery_failed` at registration | Cloudflare refused the message; `verification_email_failed` in the logs has the [error code](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/#error-codes). `E_SENDER_DOMAIN_NOT_AVAILABLE`: the domain of `EMAIL_FROM` is not onboarded. `E_RECIPIENT_PLAN_RESTRICTED`: the account is on the free plan. `E_DAILY_LIMIT_EXCEEDED`: new accounts start with a low daily quota, and a higher one can be requested |
