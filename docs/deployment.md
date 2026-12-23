# Deployment

CubeSync runs as one Cloudflare Worker (`cubesync`) with one D1 database. This guide covers setting that up, moving the data from the former VPS installation, and operating it afterwards.

Run all commands from a checkout of this repository after `npm ci`, with Node.js 22.18 or newer. `npx wrangler login` signs you in.

## Prerequisites

- **The Workers Paid plan.** It is required. The free plan allows 10 ms of CPU time per request, and hashing one password with Argon2id takes far more. If the Worker was deployed before the upgrade, deploy it again afterwards.
- **The domain as an active zone in the same Cloudflare account.** A Worker's custom domain only works there. If `cubetimer.cc` still uses other nameservers, add it to Cloudflare first and copy *every* DNS record, including the SPF and DKIM records of the mail domain. Keep all records "DNS only" for now so that Caddy can continue to renew its certificates.
- **A Resend API key** for the verified sending domain. The `SMTP_PASSWORD` of the VPS installation is such a key and can be reused.

## First deployment

This leaves the VPS in charge of `api.cubetimer.cc`. The Worker gets a `workers.dev` address.

1. Create the database near your users. To guarantee that the data stays in the EU, pass `--jurisdiction eu` instead of `--location`; that can only be chosen now.

   ```bash
   npx wrangler d1 create cubesync --location weur
   ```

   Put the printed id in `database_id` in `wrangler.jsonc`. Keep the binding name `DB`.

2. Check `vars` in `wrangler.jsonc` against the VPS's `/opt/cubetimer/.env`, using the [table below](#settings-of-the-vps-installation). `GOOGLE_CLIENT_IDS` is empty in the repository and must be filled in if Google sign-in is used.

3. Leave `routes` commented out. Create the tables and deploy:

   ```bash
   npm run db:migrate:remote
   npm run deploy
   ```

4. Set the secrets. Each command prompts for the value. Until `JWT_SECRET` is set, every request is answered with 500.

   ```bash
   npx wrangler secret put JWT_SECRET            # the value from the VPS, unchanged
   npx wrangler secret put RESEND_API_KEY        # the SMTP_PASSWORD from the VPS
   npx wrangler secret put GOOGLE_CLIENT_SECRET  # only if the VPS has one
   ```

5. Check it:

   ```bash
   curl https://cubesync.<your-subdomain>.workers.dev/health/ready   # {"status":"ready"}
   ```

Do not register accounts yet: the import refuses a database that already has users.

For an installation without existing data, skip to step 5 of the [cutover](#cutover) and then run `npm run create-admin -- --remote`.

### Settings of the VPS installation

| VPS `.env` | Now |
| --- | --- |
| `JWT_SECRET` | secret, **same value** |
| `SMTP_PASSWORD` | secret `RESEND_API_KEY`, same value |
| `SMTP_FROM` | `EMAIL_FROM` |
| `GOOGLE_CLIENT_SECRET` | secret, same value |
| `PUBLIC_URL` | same name, **same value** |
| `APP_ENV`, `CLIENT_URL`, `ALLOWED_ORIGINS`, `GOOGLE_CLIENT_IDS`, `LOG_ONE_TIME_LINKS`, `ACCESS_TOKEN_TTL`, `REFRESH_TOKEN_TTL`, `MAX_SYNC_MUTATIONS`, `MAX_SYNC_CHANGES`, `MAX_SYNC_RESPONSE_BYTES`, `INACTIVE_DEVICE_WINDOW` | same names |
| `DOMAIN` | `routes` in `wrangler.jsonc` |
| `RETENTION_RUN_INTERVAL` | `triggers.crons` in `wrangler.jsonc` |
| `TRUSTED_PROXIES` | gone; Cloudflare supplies the client address |
| `ENABLE_COMPRESSION` | gone; Cloudflare compresses responses |
| `DATABASE_URL`, `POSTGRES_PASSWORD`, `HTTP_ADDRESS`, `API_BIND`, `API_PORT`, `CUBESYNC_IMAGE`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_USERNAME`, `SMTP_STARTTLS` | gone |
| `WEB_DOMAIN`, `WEB_ROOT` | stay on the VPS; they belong to the web app |

## Moving the data from the VPS

Sessions survive the move: refresh tokens are copied with the data, and access tokens stay valid because `JWT_SECRET` and `PUBLIC_URL` do not change. Clients keep working offline while the API is down and synchronize afterwards.

Only `api.cubetimer.cc` moves. Caddy on the VPS also serves the web app at `cubetimer.cc` and `www.cubetimer.cc`, so **the VPS, or another web host, must stay**.

### Before the cutover

1. The export needs the final database schema of the Go service. This must print `6`; otherwise update the VPS to the latest release first.

   ```bash
   ssh <vps> 'cd /opt/cubetimer && docker compose exec -T postgres \
     psql -U cubetimer -d cubetimer -Atc "SELECT max(version_id) FROM goose_db_version"'
   ```

2. Lower the TTL of the `api` DNS records to 60 seconds, at least one old TTL ahead of time.

3. Do not push a `v*` tag until the cutover is finished. Once `routes` is enabled, a deployment from CI replaces the DNS record without asking.

4. Rehearse. The export only reads, so it can run against the live service. Note the bookmark printed by the first command, go through steps 2 to 4 of the cutover, and then empty the database again:

   ```bash
   npx wrangler d1 time-travel info DB                          # before the import
   npx wrangler d1 time-travel restore DB --bookmark=<bookmark> # after the rehearsal
   ```

   The restore overwrites the database in place. While the VPS is running, the verification may show small differences.

### Cutover

The API is unavailable from step 1 until the new DNS record has spread.

1. Stop the Go API. This freezes the data. Caddy keeps serving the web app and answers API requests with 502, which clients retry. Then take a final backup.

   ```bash
   ssh <vps> 'cd /opt/cubetimer && docker compose stop api && ./backup.sh'
   ```

2. Export. The file contains password hashes and email addresses, so keep it outside the repository and private.

   ```bash
   umask 077; mkdir -p ~/cubesync-migration
   ssh <vps> 'cd /opt/cubetimer && docker compose exec -T postgres \
     psql -U cubetimer -d cubetimer -X -At -v ON_ERROR_STOP=1 -f -' \
     < scripts/export-postgres.sql > ~/cubesync-migration/cubesync.sql.partial \
     && mv ~/cubesync-migration/cubesync.sql.partial ~/cubesync-migration/cubesync.sql
   ```

   If the command fails, it names the offending row and leaves only the `.partial` file, which must not be imported.

3. Import. It is all or nothing: after an error the database is unchanged and the command can be repeated. `tx_guard_failed` means that the database already contains users.

   ```bash
   npx wrangler d1 execute DB --remote --file ~/cubesync-migration/cubesync.sql
   ```

4. Verify. `diff` must print nothing:

   ```bash
   ssh <vps> 'cd /opt/cubetimer && docker compose exec -T postgres \
     psql -U cubetimer -d cubetimer -XAt -f -' \
     < scripts/verify-migration.sql > ~/cubesync-migration/postgres.txt
   npx wrangler d1 execute DB --remote --json --command "$(cat scripts/verify-migration.sql)" \
     | jq -r '.[].results[].summary' > ~/cubesync-migration/d1.txt
   diff ~/cubesync-migration/postgres.txt ~/cubesync-migration/d1.txt
   ```

   Client cursors are change ids, so numbering must continue where PostgreSQL stopped. These two must print the same number:

   ```bash
   ssh <vps> 'cd /opt/cubetimer && docker compose exec -T postgres \
     psql -U cubetimer -d cubetimer -Atc "SELECT last_value FROM change_log_change_id_seq"'
   npx wrangler d1 execute DB --remote --command "SELECT seq FROM sqlite_sequence WHERE name = 'change_log'"
   ```

   Then sign in with an existing account through the `workers.dev` address. This only adds a refresh token:

   ```bash
   read -rsp 'Password: ' PW; echo
   jq -n --arg p "$PW" '{email: "you@example.com", password: $p}' \
     | curl -i -H 'Content-Type: application/json' -d @- https://cubesync.<your-subdomain>.workers.dev/v1/auth/login
   ```

   Up to this point nothing has moved. To give up, start the Go API again with `docker compose start api`.

5. Move the hostname. Write down the current `A` and `AAAA` records of `api.cubetimer.cc`, uncomment `routes` in `wrangler.jsonc`, and deploy from a terminal:

   ```bash
   npm run deploy
   ```

   Wrangler reports that a DNS record for the hostname exists and asks whether to replace it. Confirm. Cloudflare then creates the new record and the certificate, which can take a few minutes. The `workers.dev` address stops working. Commit the change to `wrangler.jsonc`.

6. Smoke test:

   ```bash
   curl https://api.cubetimer.cc/health/ready
   npx wrangler tail    # shows requests live
   ```

   In `wrangler tail`, watch a real client synchronize without signing in again. Record a solve on one device and see it arrive on another. Request a password reset and check that the email arrives. If Google sign-in is used, try it.

7. Delete `~/cubesync-migration` once you no longer need it.

### Rolling back to the VPS

1. In the Cloudflare dashboard, remove the custom domain from the Worker, then restore the old `A` and `AAAA` records, DNS only. Comment out `routes` again so that the next deployment does not take the hostname back.
2. If clients have already written to D1, advance the sequence first. Otherwise clients whose cursors come from D1 would miss changes. Use the `seq` from D1's `sqlite_sequence`:

   ```sql
   SELECT setval('change_log_change_id_seq', <seq>);
   ```

3. Start the Go API: `docker compose start api`.

Everything written to D1 since the cutover is missing on the VPS:

- New accounts, password changes, and account deletions are undone.
- Solves and sessions remain on the devices that recorded or received them, but those devices consider them synchronized and do not upload them again. Later edits to them are reported as conflicts or rejected.
- Clients that refreshed their session have to sign in again.

So decide quickly. After real use of D1, fixing the Worker is better than going back.

### Decommissioning

Wait until you are sure not to roll back, for example two weeks. Then, on the VPS:

1. Copy the last file from `/var/backups/cubesync` to a safe place, and stop the backup timer: `sudo systemctl disable --now cubesync-backup.timer`.
2. Remove the `{$DOMAIN}` site from `deploy/Caddyfile`, and the `api`, `migrate`, and `postgres` services as well as Caddy's `depends_on` from `compose.yaml`. Keep the `caddy` service.
3. Apply it: `docker compose up -d --remove-orphans`, then check that `https://cubetimer.cc` still works.
4. Delete the PostgreSQL volume and the secrets in `.env` that only the API used.

In GitHub, delete the repository secrets `DEPLOY_HOST`, `DEPLOY_USER`, and `DEPLOY_SSH_KEY`.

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

A restore overwrites the database in place, and it prints a bookmark that undoes it. After restoring to an earlier time, clients are in the same situation as after a [rollback to the VPS](#rolling-back-to-the-vps): advance the numbering beyond the last id that was handed out before you let them back in.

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
- **Rate limit:** the unauthenticated auth endpoints allow about 10 requests per minute and client address. The limit is approximate and counted separately in each Cloudflare location.
- **Rotating `JWT_SECRET`:** `npx wrangler secret put JWT_SECRET`. Nobody is signed out; clients get new access tokens with their refresh tokens.

| Symptom | Cause |
| --- | --- |
| every request returns 500 | invalid configuration; `configuration_error` in the logs lists every problem |
| `/health/ready` returns 503 | the database is unreachable or migrations have not been applied |
| sign-in fails and the logs show an exceeded CPU limit | the account is on the free plan, or the Worker was not deployed again after upgrading |
| 503 `email_delivery_failed` at registration | Resend refused the message: check `RESEND_API_KEY` and that the domain of `EMAIL_FROM` is verified |
