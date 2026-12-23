-- Prints the former PostgreSQL database as SQL that loads into an empty D1
-- database with the schema of migrations/0001_initial.sql. Reads one
-- consistent snapshot and changes nothing. See docs/deployment.md.
--
--   psql -X -At -v ON_ERROR_STOP=1 -f export-postgres.sql > cubesync.sql
--
-- A value that D1 could not hold stops the export with an error and a non-zero
-- exit status. The output is then incomplete and must not be used.

\set QUIET on
\set FETCH_COUNT 1000
SET client_encoding = 'UTF8';
SET client_min_messages = warning;

-- lit() renders a value as a SQLite literal.

CREATE FUNCTION pg_temp.lit(value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN value IS NULL THEN 'NULL'
    -- Wrangler deletes or rejects this phrase anywhere in the file, even inside a string.
    WHEN position('BEGIN TRANSACTION' IN value) > 0
      THEN 'CAST(X''' || encode(convert_to(value, 'UTF8'), 'hex') || ''' AS TEXT)'
    -- Not quote_literal(): its E'' form for backslashes is not valid SQLite.
    ELSE '''' || replace(value, '''', '''''') || ''''
  END
$$;

CREATE FUNCTION pg_temp.lit(value uuid) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.lit(value::text)
$$;

CREATE FUNCTION pg_temp.lit(value jsonb) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.lit(value::text)
$$;

CREATE FUNCTION pg_temp.lit(value bytea) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.lit(encode(value, 'hex'))
$$;

CREATE FUNCTION pg_temp.lit(value bigint) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(value::text, 'NULL')
$$;

CREATE FUNCTION pg_temp.lit(value boolean) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(value::int::text, 'NULL')
$$;

CREATE FUNCTION pg_temp.lit(value timestamptz) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  utc timestamp := value AT TIME ZONE 'UTC';
BEGIN
  IF value IS NULL THEN
    RETURN 'NULL';
  END IF;
  IF NOT isfinite(value) OR utc < '0001-01-01 BC' OR utc >= '10000-01-01' THEN
    RAISE EXCEPTION 'timestamp % is outside the years 0000 to 9999', value;
  END IF;
  -- PostgreSQL calls the year 0000 "1 BC" and would print it as 0001.
  RETURN '''' || CASE WHEN utc < '0001-01-01' THEN '0000' ELSE to_char(utc, 'YYYY') END
    || to_char(utc, '-MM-DD"T"HH24:MI:SS.US"Z"') || '''';
END
$$;

CREATE FUNCTION pg_temp.insert_row(target text, columns text, VARIADIC literals text[])
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  statement text := 'INSERT INTO ' || target || ' (' || columns || ') VALUES ('
    || array_to_string(literals, ',', '<missing>') || ');';
BEGIN
  IF octet_length(statement) > 100000 THEN
    RAISE EXCEPTION 'a row of % needs % bytes of SQL, but D1 allows 100000 per statement: %...',
      target, octet_length(statement), left(statement, 300)
      USING HINT = 'Shorten the text in that row, then export again.';
  END IF;
  RETURN statement;
END
$$;

BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

-- Refuse to load on top of existing accounts, and drop telemetry of test requests.
SELECT 'INSERT INTO tx_guard (ok) SELECT 0 WHERE EXISTS (SELECT 1 FROM users);';
SELECT 'DELETE FROM request_stats_hourly;';
SELECT 'DELETE FROM request_errors;';

-- Parents come before the rows that reference them.

SELECT pg_temp.insert_row('users', 'id,email,email_verified_at,user_role,created_at,updated_at',
  pg_temp.lit(id), pg_temp.lit(email), pg_temp.lit(email_verified_at), pg_temp.lit(user_role),
  pg_temp.lit(created_at), pg_temp.lit(updated_at))
FROM users;

SELECT pg_temp.insert_row('password_credentials', 'user_id,password_hash,updated_at',
  pg_temp.lit(user_id), pg_temp.lit(password_hash), pg_temp.lit(updated_at))
FROM password_credentials;

-- Databases created before Sign in with Apple was removed may still hold identities that nothing can use.
SELECT pg_temp.insert_row('identities', 'id,user_id,provider,subject,email,created_at',
  pg_temp.lit(id), pg_temp.lit(user_id), pg_temp.lit(provider), pg_temp.lit(subject), pg_temp.lit(email),
  pg_temp.lit(created_at))
FROM identities WHERE provider = 'google';

SELECT pg_temp.insert_row('refresh_tokens',
  'id,family_id,user_id,token_hash,expires_at,used_at,revoked_at,created_at',
  pg_temp.lit(id), pg_temp.lit(family_id), pg_temp.lit(user_id), pg_temp.lit(token_hash),
  pg_temp.lit(expires_at), pg_temp.lit(used_at), pg_temp.lit(revoked_at), pg_temp.lit(created_at))
FROM refresh_tokens;

SELECT pg_temp.insert_row('one_time_tokens', 'id,user_id,kind,token_hash,expires_at,used_at,created_at',
  pg_temp.lit(id), pg_temp.lit(user_id), pg_temp.lit(kind), pg_temp.lit(token_hash),
  pg_temp.lit(expires_at), pg_temp.lit(used_at), pg_temp.lit(created_at))
FROM one_time_tokens;

SELECT pg_temp.insert_row('devices', 'user_id,id,first_seen_at,last_seen_at,last_ack_cursor,platform,name',
  pg_temp.lit(user_id), pg_temp.lit(id), pg_temp.lit(first_seen_at), pg_temp.lit(last_seen_at),
  pg_temp.lit(last_ack_cursor), pg_temp.lit(platform), pg_temp.lit(name))
FROM devices;

SELECT pg_temp.insert_row('cube_sessions',
  'user_id,id,name,event,kind,started_at,ended_at,archived,version,updated_at,deleted_at',
  pg_temp.lit(user_id), pg_temp.lit(id), pg_temp.lit(name), pg_temp.lit(event), pg_temp.lit(kind),
  pg_temp.lit(started_at), pg_temp.lit(ended_at), pg_temp.lit(archived), pg_temp.lit(version),
  pg_temp.lit(updated_at), pg_temp.lit(deleted_at))
FROM cube_sessions;

SELECT pg_temp.insert_row('solves',
  'user_id,id,session_id,duration_ms,penalty,solved_at,scramble,event,timing_device,version,updated_at,deleted_at',
  pg_temp.lit(user_id), pg_temp.lit(id), pg_temp.lit(session_id), pg_temp.lit(duration_ms),
  pg_temp.lit(penalty), pg_temp.lit(solved_at), pg_temp.lit(scramble), pg_temp.lit(event),
  pg_temp.lit(timing_device), pg_temp.lit(version), pg_temp.lit(updated_at), pg_temp.lit(deleted_at))
FROM solves;

SELECT pg_temp.insert_row('processed_mutations', 'user_id,device_id,mutation_id,outcome,created_at',
  pg_temp.lit(user_id), pg_temp.lit(device_id), pg_temp.lit(mutation_id), pg_temp.lit(outcome),
  pg_temp.lit(created_at))
FROM processed_mutations;

SELECT pg_temp.insert_row('change_log',
  'change_id,user_id,entity_type,entity_id,operation,version,payload,created_at',
  pg_temp.lit(change_id), pg_temp.lit(user_id), pg_temp.lit(entity_type), pg_temp.lit(entity_id),
  pg_temp.lit(operation), pg_temp.lit(version), pg_temp.lit(payload), pg_temp.lit(created_at))
FROM change_log;

SELECT pg_temp.insert_row('request_stats_hourly',
  'bucket_hour,method,route,status_code,request_count,total_duration_ms,max_duration_ms',
  pg_temp.lit(bucket_hour), pg_temp.lit(method), pg_temp.lit(route), pg_temp.lit(status_code),
  pg_temp.lit(request_count), pg_temp.lit(total_duration_ms), pg_temp.lit(max_duration_ms))
FROM request_stats_hourly;

SELECT pg_temp.insert_row('request_errors', 'id,created_at,user_id,method,route,status_code,code,message',
  pg_temp.lit(id), pg_temp.lit(created_at), pg_temp.lit(user_id), pg_temp.lit(method), pg_temp.lit(route),
  pg_temp.lit(status_code), pg_temp.lit(code), pg_temp.lit(message))
FROM request_errors;

-- Clients hold change_log ids as cursors, so D1 must continue after the last id
-- PostgreSQL ever handed out, not after the largest one that still exists.
SELECT 'DELETE FROM sqlite_sequence WHERE name IN (''change_log'', ''request_errors'');';
SELECT format('INSERT INTO sqlite_sequence (name, seq) VALUES (''change_log'', %s);',
  greatest((SELECT max(change_id) FROM change_log), CASE WHEN is_called THEN last_value ELSE 0 END))
FROM change_log_change_id_seq;
SELECT format('INSERT INTO sqlite_sequence (name, seq) VALUES (''request_errors'', %s);',
  greatest((SELECT max(id) FROM request_errors), CASE WHEN is_called THEN last_value ELSE 0 END))
FROM request_errors_id_seq;

COMMIT;
