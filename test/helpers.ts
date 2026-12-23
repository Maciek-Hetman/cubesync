import { env, exports } from "cloudflare:workers";
import { issueAccessToken } from "../src/auth/tokens.ts";
import { loadConfig } from "../src/config.ts";
import { timestampFromMillis } from "../src/time.ts";

export const config = loadConfig(env);

export interface ApiOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface ApiResult {
  status: number;
  headers: Headers;
  // Untyped on purpose: tests assert it field by field.
  body: any;
}

/** Calls the Worker over HTTP. Each call uses a fresh client IP unless CF-Connecting-IP is given. */
export async function api(method: string, path: string, options: ApiOptions = {}): Promise<ApiResult> {
  const headers = new Headers({ "CF-Connecting-IP": randomIP(), ...options.headers });
  if (options.token) headers.set("Authorization", `Bearer ${options.token}`);
  const body = options.body === undefined ? undefined
    : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  const response = await exports.default.fetch(new Request(`https://sync.example.test${path}`, { method, headers, body }));
  const text = await response.text();
  const isJSON = response.headers.get("Content-Type")?.startsWith("application/json");
  return { status: response.status, headers: response.headers, body: isJSON ? JSON.parse(text) : text };
}

function randomIP(): string {
  return `10.${[...crypto.getRandomValues(new Uint8Array(3))].join(".")}`;
}

export interface TestUser {
  id: string;
  email: string;
  token: string;
}

/** Inserts a user directly and mints an access token for it. */
export async function createUser(options: { verified?: boolean; role?: "user" | "admin" } = {}): Promise<TestUser> {
  const { verified = true, role = "user" } = options;
  const id = crypto.randomUUID();
  const email = `${id}@example.test`;
  const now = timestampFromMillis(Date.now());
  await env.DB.prepare(
    "INSERT INTO users (id, email, email_verified_at, user_role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(id, email, verified ? now : null, role, now, now).run();
  return { id, email, token: await issueAccessToken(config, { userId: id, emailVerified: verified, role }) };
}
