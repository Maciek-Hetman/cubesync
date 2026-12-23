// Creates a verified admin account: npm run create-admin -- --local | --remote
//
// Credentials are only ever typed at the prompts, never passed as flags or
// environment variables. The rules and Argon2id parameters are the Worker's own
// (src/auth/credentials.ts), and only the password hash leaves this process.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import setupWasm from "argon2id/lib/setup.js";
import { hashPasswordWith, isValidEmail, normalizeEmail, validatePassword } from "../src/auth/credentials.ts";
import { ApiError } from "../src/http.ts";
import { timestampFromMillis } from "../src/time.ts";

const ROOT = path.join(import.meta.dirname, "..");
const WRANGLER = path.join(ROOT, "node_modules/wrangler/bin/wrangler.js");
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

/** An expected failure whose message is all the operator needs. */
class UserError extends Error {}

function parseTarget(args: string[]): string {
  const [target] = args;
  if (args.length !== 1 || (target !== "--local" && target !== "--remote")) {
    throw new UserError(
      "usage: npm run create-admin -- --local | --remote\nOther arguments are not accepted; enter credentials when prompted",
    );
  }
  return target;
}

async function promptCredentials(): Promise<{ email: string; password: string }> {
  if (!process.stdin.isTTY) throw new UserError("create-admin requires an interactive terminal");
  let hidden = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!hidden) process.stdout.write(chunk);
      done();
    },
  });
  // No history: the arrow keys must not bring the password back at a visible prompt.
  const prompts = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const closed = new AbortController();
  prompts.on("close", () => closed.abort());

  const ask = async (label: string, field: string, secret = false): Promise<string> => {
    const answer = prompts.question(label, { signal: closed.signal });
    hidden = secret;
    try {
      return await answer;
    } catch {
      throw new UserError(`${field} could not be read`);
    } finally {
      if (secret) process.stdout.write("\n");
      hidden = false;
    }
  };

  try {
    const email = normalizeEmail(await ask("Email: ", "email"));
    if (email === "") throw new UserError("email is required");
    const password = await ask("Password: ", "password", true);
    const confirmation = await ask("Confirm password: ", "password", true);
    if (password !== confirmation) throw new UserError("passwords do not match");
    return { email, password };
  } finally {
    prompts.close();
  }
}

async function hashPassword(password: string): Promise<string> {
  const load = (file: string) => (imports: WebAssembly.Imports) =>
    WebAssembly.instantiate(readFileSync(path.join(ROOT, "node_modules/argon2id/dist", file)), imports);
  return hashPasswordWith(await setupWasm(load("simd.wasm"), load("no-simd.wasm")), password);
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Runs the file through Wrangler, which applies all of it or nothing, and returns its output on failure. */
function executeSQL(target: string, sql: string): string | null {
  // A signal must not end this process before the file with the hash is deleted.
  const ignore = () => {};
  for (const signal of SIGNALS) process.on(signal, ignore);
  const directory = mkdtempSync(path.join(tmpdir(), "cubesync-"));
  try {
    const file = path.join(directory, "admin.sql");
    writeFileSync(file, sql, { mode: 0o600 });
    const result = spawnSync(process.execPath, [WRANGLER, "d1", "execute", "DB", target, "--yes", "--file", file], {
      cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return result.status === 0 ? null : `${result.stdout}${result.stderr}`;
  } finally {
    rmSync(directory, { recursive: true, force: true });
    for (const signal of SIGNALS) process.off(signal, ignore);
  }
}

async function createAdmin(target: string): Promise<void> {
  const { email, password } = await promptCredentials();
  if (!isValidEmail(email)) throw new UserError("email address is invalid");
  validatePassword(password);

  const id = quote(crypto.randomUUID());
  const now = quote(timestampFromMillis(Date.now()));
  const failure = executeSQL(target, `
INSERT INTO users (id, email, email_verified_at, user_role, created_at, updated_at)
VALUES (${id}, ${quote(email)}, ${now}, 'admin', ${now}, ${now});
INSERT INTO password_credentials (user_id, password_hash, updated_at)
VALUES (${id}, ${quote(await hashPassword(password))}, ${now});
`);
  if (failure === null) {
    console.log("admin account created");
  } else if (failure.includes("UNIQUE constraint failed: users.email")) {
    throw new UserError("an account already exists for this email");
  } else if (failure.includes("no such table")) {
    throw new UserError(`database schema is not up to date; run npm run db:migrate:${target.slice(2)} first`);
  } else {
    throw new UserError(`${failure}\nadmin account could not be created`);
  }
}

try {
  await createAdmin(parseTarget(process.argv.slice(2)));
} catch (error) {
  if (!(error instanceof UserError || error instanceof ApiError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
