import type { Config } from "./config.ts";
import { parseTimestamp } from "./time.ts";
import { parseUUID, ZERO_UUID } from "./uuid.ts";

/** An expected failure that is reported to the client as `{error: {code, message}}`. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export interface Principal {
  userId: string;
  emailVerified: boolean;
  role: string;
}

export interface Context {
  request: Request;
  url: URL;
  env: Env;
  config: Config;
  execution: ExecutionContext;
  params: Record<string, string>;
}

/** Context of routes declared with `auth`. */
export interface AuthedContext extends Context {
  user: Principal;
}

interface RouteBase {
  method: "GET" | "POST" | "PUT" | "DELETE";
  /** Path with `{name}` parameters. Also the label used in request telemetry. */
  path: string;
  /** Message of the 500 returned when the handler throws something other than ApiError. */
  failureMessage?: string;
  /** Counts against the strict limit of the client address, or of the user on routes with `auth`. */
  rateLimited?: boolean;
}

export interface PublicRoute extends RouteBase {
  auth?: undefined;
  handler: (context: Context) => Response | Promise<Response>;
}

export interface AuthedRoute extends RouteBase {
  /** user: any valid access token. verified: also a verified email. admin: also the admin role. */
  auth: "user" | "verified" | "admin";
  handler: (context: AuthedContext) => Response | Promise<Response>;
}

export type Route = PublicRoute | AuthedRoute;

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

const MAX_BODY_BYTES = 2 << 20;

/** Raised by the field readers below when a value has the wrong shape. */
export class DecodeError extends Error {}

/** Reads a JSON body and decodes it, mapping any problem to 400 invalid_json. */
export async function readJSON<T>(request: Request, decode: (body: JSONObject) => T): Promise<T> {
  try {
    return decode(object(JSON.parse(await readBody(request))));
  } catch (error) {
    if (error instanceof DecodeError || error instanceof SyntaxError) {
      throw new ApiError(400, "invalid_json", "request body is invalid");
    }
    throw error;
  }
}

async function readBody(request: Request): Promise<string> {
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_BODY_BYTES) throw new DecodeError("body too large");
  if (!request.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of request.body as ReadableStream<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw new DecodeError("body too large");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

export type JSONObject = Record<string, unknown>;

// Field readers. A missing or null field reads as the zero value (empty string,
// 0, false, zero UUID, null), so required fields are enforced by validation.

/** Requires a JSON object. With `allowed`, any other key is an error. */
export function object(value: unknown, allowed?: readonly string[]): JSONObject {
  if (value === null || value === undefined) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new DecodeError("expected an object");
  if (allowed) {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) throw new DecodeError(`unknown field ${key}`);
    }
  }
  return value as JSONObject;
}

export function array(body: JSONObject, key: string): unknown[] {
  const value = body[key] ?? [];
  if (!Array.isArray(value)) throw new DecodeError(`${key} must be an array`);
  return value;
}

export function string(body: JSONObject, key: string): string {
  const value = body[key] ?? "";
  if (typeof value !== "string") throw new DecodeError(`${key} must be a string`);
  return value.toWellFormed();
}

export function integer(body: JSONObject, key: string): number {
  const value = body[key] ?? 0;
  if (!Number.isSafeInteger(value)) throw new DecodeError(`${key} must be an integer`);
  return value as number;
}

export function boolean(body: JSONObject, key: string): boolean {
  const value = body[key] ?? false;
  if (typeof value !== "boolean") throw new DecodeError(`${key} must be a boolean`);
  return value;
}

export function optionalUUID(body: JSONObject, key: string): string | null {
  const value = body[key] ?? null;
  if (value === null) return null;
  const parsed = typeof value === "string" ? parseUUID(value) : null;
  if (parsed === null) throw new DecodeError(`${key} must be a UUID`);
  return parsed;
}

export function uuid(body: JSONObject, key: string): string {
  return optionalUUID(body, key) ?? ZERO_UUID;
}

/** Reads an RFC 3339 timestamp into its stored form. */
export function optionalTimestamp(body: JSONObject, key: string): string | null {
  const value = body[key] ?? null;
  if (value === null) return null;
  const parsed = typeof value === "string" ? parseTimestamp(value) : null;
  if (parsed === null) throw new DecodeError(`${key} must be an RFC 3339 timestamp`);
  return parsed;
}

const encoder = new TextEncoder();

/** Length limits in the API are in UTF-8 bytes. */
export function byteLength(value: string): number {
  return encoder.encode(value).byteLength;
}
