# Deployment

CubeSync runs as one Cloudflare Worker (`cubesync`) with one D1 database. This guide covers setting that up and operating it afterwards.

Run all commands from a checkout of this repository after `npm ci`, with Node.js 22.18 or newer. `npx wrangler login` signs you in.

## Prerequisites

- **The Workers Paid plan.** It is required. The free plan allows 10 ms of CPU time per request, and hashing one password with Argon2id takes far more. If the Worker was deployed before the upgrade, deploy it again afterwards.
- **The domain as an active zone in the same Cloudflare account.** A Worker's custom domain only works there. If `cubetimer.cc` still uses other nameservers, add it to Cloudflare first and copy the DNS records, including the SPF and DKIM records of the mail domain.
- **A Resend API key** for the verified sending domain.

## First deployment

1. Create the database near your users. To guarantee that the data stays in the EU, pass `--jurisdiction eu` instead of `--location`; that can only be chosen now.

   ```bash
   npx wrangler d1 create cubesync --location weur
   ```

   Put the printed id in `database_id` in `wrangler.jsonc`. Keep the binding name `DB`.

2. Check `vars` in `wrangler.jsonc`. `GOOGLE_CLIENT_IDS` is empty in the repository and must be filled in if Google sign-in is used.

3. Leave `routes` commented out. Create the tables and deploy:

   ```bash
   npm run db:migrate:remote
   npm run deploy
   ```

   The Worker gets a `workers.dev` address.

4. Set the secrets. Each command prompts for the value. Until `JWT_SECRET` is set, every request is answered with 500.

   ```bash
   openssl rand -base64 48                       # a new value for JWT_SECRET
   npx wrangler secret put JWT_SECRET
   npx wrangler secret put RESEND_API_KEY
   npx wrangler secret put GOOGLE_CLIENT_SECRET  # only for a confidential Google client
   ```

5. Check it:

   ```bash
   curl https://cubesync.<your-subdomain>.workers.dev/health/ready   # {"status":"ready"}
   ```

6. Connect the hostname: uncomment `routes` in `wrangler.jsonc`, then deploy from a terminal.

   ```bash
   npm run deploy
   ```

   If `api.cubetimer.cc` still has a DNS record for the former server, Wrangler asks whether to replace it. Confirm. Creating the certificate can take a few minutes. The `workers.dev` address stops working. Commit the changes to `wrangler.jsonc`.

7. Check the result, and watch a real client register and synchronize:

   ```bash
   curl https://api.cubetimer.cc/health/ready
   npx wrangler tail
   ```

8. Create an admin account, if you want one: `npm run create-admin -- --remote`.

This Worker serves only the API. The web app at `cubetimer.cc`, which the former server also hosted, needs its own hosting.

## Releases

Pushing a `v*` tag runs the checks, applies new migrations, and deploys. The workflow needs two repository secrets:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`: create it from the "Edit Cloudflare Workers" template, add *Account > D1 > Edit*, and restrict it to this account and zone.

Migrations run while the previous version is still serving, so each one must be compatible with the code before it. Add columns or tables first and remove old ones in a later release.

To undo a release:

```bash
npx wrangler rollback
```

This restores the previous code, not the database.

## Backups

D1 records every change (Time Travel). On the paid plan the database can be restored to any minute of the last 30 days:

```bash
npx wrangler d1 time-travel info DB --timestamp=2026-12-01T12:00:00Z
npx wrangler d1 time-travel restore DB --timestamp=2026-12-01T12:00:00Z
```

A restore overwrites the database in place, and it prints a bookmark that undoes it. After restoring to an earlier time, changes made since then exist only on the devices that hold them. Clients would also skip new changes whose ids they have already seen, so advance the numbering beyond the last id that was handed out before you let them back in.

```sql
UPDATE sqlite_sequence SET seq = <last seq before the restore> WHERE name = 'change_log';
```

Time Travel does not help if the database or the account is lost, so also keep exports elsewhere. An export blocks other requests while it runs and contains password hashes:

```bash
npx wrangler d1 export DB --remote --output ~/backups/cubesync-$(date -u +%F).sql
```

## Operations

- **Logs:** `npx wrangler tail`, or the Worker's Observability page in the dashboard. Log entries are JSON with a `message` such as `http_request`, `request_failed`, or `verification_email_failed`.
- **Maintenance:** a cron trigger runs hourly and prunes acknowledged changes, expired tokens, and old telemetry. A failed run is marked as failed on the Worker's cron events page.
- **Rate limit:** the unauthenticated auth endpoints allow about 10 requests per minute and client address (IPv6: per /64 network), changing a password and linking Google about 10 per minute and user. The limit is approximate and counted separately in each Cloudflare location.
- **Rotating `JWT_SECRET`:** `npx wrangler secret put JWT_SECRET`. Nobody is signed out; clients get new access tokens with their refresh tokens.

| Symptom | Cause |
| --- | --- |
| every request returns 500 | invalid configuration; `configuration_error` in the logs lists every problem |
| `/health/ready` returns 503 | the database is unreachable or migrations have not been applied |
| sign-in fails and the logs show an exceeded CPU limit | the account is on the free plan, or the Worker was not deployed again after upgrading |
| 503 `email_delivery_failed` at registration | Resend refused the message: check `RESEND_API_KEY` and that the domain of `EMAIL_FROM` is verified |
