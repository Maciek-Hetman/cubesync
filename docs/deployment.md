# Deployment

CubeSync runs as one Cloudflare Worker (`cubesync`) with one D1 database. This guide covers setting that up and operating it afterwards.

Run all commands from a checkout of this repository after `npm ci`, with Node.js 22.18 or newer. `npx wrangler login` signs you in.

## Prerequisites

- **The Workers Paid plan.** It is required. The free plan allows 10 ms of CPU time per request, and hashing one password with Argon2id takes far more. If the Worker was deployed before the upgrade, deploy it again afterwards.
- **The domain as an active zone in the same Cloudflare account.** A Worker's custom domain only works there. If `cubetimer.cc` still uses other nameservers, add it to Cloudflare first and copy the DNS records, including the SPF and DKIM records of the mail domain. If DNSSEC is enabled at the registrar, turn it off there and wait until the old DS record has expired before changing nameservers; otherwise the whole domain stops resolving.
- **A Resend API key** for the verified sending domain.
- **The web app, hosted again at `https://cubetimer.cc`.** The former server hosted it too, and this Worker serves only the API. Verification and password reset emails link to `CLIENT_URL/verify-email` and `CLIENT_URL/reset-password`, so nobody can finish registering by email without it. It must be that exact origin: browsers keep the solves of web users per origin.
- **App and web releases that keep the solves of former accounts.** The new database starts empty. As soon as this server answers, it rejects the refresh tokens of the former one, and clients that do not handle this sign the user out and stop showing the solves of the old account, although they are still on the device. While `api.cubetimer.cc` is unreachable they keep everything visible. So release the clients first and give users time to update; connecting the hostname (step 6) is what triggers it. See [Another account or a reset server](sync-protocol.md#another-account-or-a-reset-server).

Until then, delete the DNS records of `cubetimer.cc`, `www`, and `api` that point to the former server. Whoever is assigned that IP address next would receive what clients and browsers send there, including tokens.

## First deployment

1. Create the database near your users. To guarantee that the data stays in the EU, pass `--jurisdiction eu` instead of `--location`; that can only be chosen now.

   ```bash
   npx wrangler d1 create cubesync --location weur --binding DB
   ```

   `wrangler.jsonc` must end up with the printed id as `database_id` and with a single entry in `d1_databases`, whose binding is `DB`. Correct it by hand if Wrangler did not update it or added a second entry.

2. Check `vars` in `wrangler.jsonc`. `GOOGLE_CLIENT_IDS` is empty in the repository and must be filled in if Google sign-in is used. After any change to `vars`, run `npm run generate` and commit `worker-configuration.d.ts` too, or CI fails.

3. Leave `routes` commented out. Create the tables and deploy:

   ```bash
   npm run db:migrate:remote
   npm run deploy
   npx wrangler d1 execute DB --remote --command "SELECT seq FROM sqlite_sequence WHERE name = 'change_log'"
   ```

   The last command must print 1000000000. That is how cursors of the former server are recognized. The Worker gets a `workers.dev` address.

4. Set the secrets. Each command prompts for the value. Until `JWT_SECRET` is set, every request is answered with 500. Generate its value with the first command.

   ```bash
   openssl rand -base64 48
   npx wrangler secret put JWT_SECRET
   npx wrangler secret put RESEND_API_KEY
   ```

   A confidential Google client also needs `GOOGLE_CLIENT_SECRET`.

5. Check it. The answer must be `{"status":"ready"}`.

   ```bash
   curl https://cubesync.<your-subdomain>.workers.dev/health/ready
   ```

6. Once the updated clients are out, connect the hostname: uncomment `routes` in `wrangler.jsonc`, then deploy from a terminal.

   ```bash
   npm run deploy
   ```

   If `api.cubetimer.cc` still has a DNS record for the former server, Wrangler asks whether to replace it. Confirm. Creating the certificate can take a few minutes. The `workers.dev` address stops working. Commit the changes to `wrangler.jsonc`.

7. Check the result, and watch a real client register and synchronize. If the native apps are refused before their requests reach the Worker, look for a bot protection feature of the zone and exclude `api.cubetimer.cc` from it.

   ```bash
   curl https://api.cubetimer.cc/health/ready
   npx wrangler tail
   ```

8. Create an admin account, if you want one: `npm run create-admin -- --remote`.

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
- **Maintenance:** a cron trigger runs hourly and prunes acknowledged changes, expired tokens, and old telemetry. A failed run is marked as failed on the Worker's cron events page.
- **Rate limit:** the unauthenticated auth endpoints allow about 10 requests per minute and client address (IPv6: per /64 network), changing a password and linking Google about 10 per minute and user. The limit is approximate and counted separately in each Cloudflare location.
- **Rotating `JWT_SECRET`:** `npx wrangler secret put JWT_SECRET`. Nobody is signed out; clients get new access tokens with their refresh tokens.

| Symptom | Cause |
| --- | --- |
| every request returns 500 | invalid configuration; `configuration_error` in the logs lists every problem |
| `/health/ready` returns 503 | the database is unreachable or migrations have not been applied |
| sign-in fails and the logs show an exceeded CPU limit | the account is on the free plan, or the Worker was not deployed again after upgrading |
| 503 `email_delivery_failed` at registration | Resend refused the message: check `RESEND_API_KEY` and that the domain of `EMAIL_FROM` is verified |
