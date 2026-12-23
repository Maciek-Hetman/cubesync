/* One summary line per table. Runs unchanged on PostgreSQL and on D1, and both
   must print the same lines. See docs/deployment.md. */
SELECT 'users ' || count(*) || ' rows, ' || count(email_verified_at) || ' verified' AS summary FROM users;
SELECT 'password_credentials ' || count(*) || ' rows' AS summary FROM password_credentials;
SELECT 'google identities ' || count(*) || ' rows' AS summary FROM identities WHERE provider = 'google';
SELECT 'refresh_tokens ' || count(*) || ' rows, ' || count(revoked_at) || ' revoked' AS summary FROM refresh_tokens;
SELECT 'one_time_tokens ' || count(*) || ' rows' AS summary FROM one_time_tokens;
SELECT 'devices ' || count(*) || ' rows' AS summary FROM devices;
SELECT 'cube_sessions ' || count(*) || ' rows, ' || count(deleted_at) || ' deleted, versions '
  || coalesce(sum(version), 0) || ', name characters ' || coalesce(sum(length(name)), 0) AS summary
FROM cube_sessions;
SELECT 'solves ' || count(*) || ' rows, ' || count(deleted_at) || ' deleted, versions '
  || coalesce(sum(version), 0) || ', milliseconds ' || coalesce(sum(duration_ms), 0)
  || ', scramble characters ' || coalesce(sum(length(scramble)), 0) AS summary
FROM solves;
SELECT 'processed_mutations ' || count(*) || ' rows' AS summary FROM processed_mutations;
SELECT 'change_log ' || count(*) || ' rows, last id ' || coalesce(max(change_id), 0)
  || ', payload characters ' || coalesce(sum(length(CAST(payload AS TEXT))), 0) AS summary
FROM change_log;
