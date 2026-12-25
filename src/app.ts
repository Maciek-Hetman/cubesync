import { recordError, recordRequest } from "./admin/telemetry.ts";
import { parseAccessToken } from "./auth/tokens.ts";
import { type Config, loadConfig } from "./config.ts";
import { ApiError, type AuthedRoute, type Context, type Principal, type Route } from "./http.ts";
import { routes } from "./routes.ts";

interface Match {
  route: Route;
  params: Record<string, string>;
}

const compiled = routes.map((route) => ({
  route,
  pattern: new RegExp(`^${route.path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)")}$`),
}));

/** Finds the route for a request, or the methods the path supports when only the method is wrong. */
function matchRoute(method: string, path: string): Match | string[] {
  const allowed: string[] = [];
  for (const { route, pattern } of compiled) {
    const match = pattern.exec(path);
    if (!match) continue;
    if (route.method === method) return { route, params: decodeParams(match.groups ?? {}) };
    allowed.push(route.method);
  }
  return allowed;
}

function decodeParams(groups: Record<string, string>): Record<string, string> {
  try {
    return Object.fromEntries(Object.entries(groups).map(([name, value]) => [name, decodeURIComponent(value)]));
  } catch {
    // A malformed escape cannot name anything; leave it for the handler to reject.
    return { ...groups };
  }
}

export async function handleRequest(request: Request, env: Env, execution: ExecutionContext): Promise<Response> {
  const started = Date.now();
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (error) {
    console.error({ message: "configuration_error", error: describe(error) });
    return errorResponse(new ApiError(500, "internal_error", "request could not be completed"));
  }

  const url = new URL(request.url);
  const result = await dispatch({ request, url, env, config, execution, params: {} });
  const headers = result.response.headers;
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Cache-Control", "no-store");
  setCORSHeaders(headers, request.headers.get("Origin"), config);

  const durationMs = Date.now() - started;
  console.log({
    message: "http_request",
    method: request.method,
    path: url.pathname,
    status: result.response.status,
    duration_ms: durationMs,
    request_id: request.headers.get("CF-Ray") ?? "",
  });
  // Preflights are not API usage, and counting them would cost database writes.
  if (request.method !== "OPTIONS") {
    recordRequest(env, execution, {
      method: request.method, route: result.route, status: result.response.status, durationMs,
    });
  }
  return result.response;
}

/** Runs the matching route. `route` is empty when nothing matched. */
async function dispatch(context: Context): Promise<{ response: Response; route: string }> {
  const { request, url, env, config, execution } = context;
  if (request.method === "OPTIONS") return { response: new Response(null, { status: 204 }), route: "" };

  const match = matchRoute(request.method, url.pathname);
  if (Array.isArray(match)) {
    const response = match.length > 0
      ? new Response(null, { status: 405, headers: { Allow: match.join(", ") } })
      : new Response("404 page not found\n", { status: 404 });
    return { response, route: "" };
  }

  const { route } = match;
  context.params = match.params;
  let user: Principal | undefined;
  try {
    if (route.auth) {
      user = await authenticate(request, config);
      authorize(user, route.auth);
      if (route.rateLimited) await enforceRateLimit(env, `user:${user.userId}`);
      return { response: await route.handler({ ...context, user }), route: route.path };
    }
    if (route.rateLimited) await enforceRateLimit(env, clientNetwork(request));
    return { response: await route.handler(context), route: route.path };
  } catch (error) {
    let failure: ApiError;
    if (error instanceof ApiError) {
      failure = error;
    } else {
      console.error({ message: "request_failed", route: route.path, error: describe(error) });
      failure = new ApiError(500, "internal_error", route.failureMessage ?? "request could not be completed");
    }
    recordError(env, execution, {
      userId: user?.userId ?? null, method: request.method, route: route.path,
      status: failure.status, code: failure.code, message: failure.message,
    });
    return { response: errorResponse(failure), route: route.path };
  }
}

async function authenticate(request: Request, config: Config): Promise<Principal> {
  const token = /^Bearer (.+)$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (token) {
    try {
      return await parseAccessToken(config, token);
    } catch {
      // Reported below exactly like a missing token.
    }
  }
  throw new ApiError(401, "unauthorized", "a valid bearer token is required");
}

function authorize(user: Principal, required: AuthedRoute["auth"]): void {
  if (required === "verified" && !user.emailVerified) {
    throw new ApiError(403, "email_not_verified", "verify your email before synchronizing");
  }
  if (required === "admin" && user.role !== "admin") {
    throw new ApiError(403, "forbidden", "admin access is required");
  }
}

/** The client's IPv4 address or IPv6 /64, which is the least that one IPv6 customer controls. */
function clientNetwork(request: Request): string {
  // Cloudflare sets CF-Connecting-IP itself, so clients cannot spoof it.
  const address = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.split("::");
  const groups = head === "" ? [] : head.split(":");
  if (tail !== undefined) {
    const after = tail === "" ? [] : tail.split(":");
    while (groups.length + after.length < 8) groups.push("0");
    groups.push(...after);
  }
  return groups.slice(0, 4).map((group) => group.toLowerCase().replace(/^0+(?=.)/, "")).join(":");
}

async function enforceRateLimit(env: Env, key: string): Promise<void> {
  const { success } = await env.AUTH_RATE_LIMITER.limit({ key });
  if (!success) throw new ApiError(429, "rate_limited", "too many requests", { "Retry-After": "60" });
}

function setCORSHeaders(headers: Headers, origin: string | null, config: Config): void {
  if (!origin || !config.allowedOrigins.includes(origin)) return;
  headers.set("Access-Control-Allow-Origin", origin);
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Sync-Protocol");
  headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  // Two hours is the most that Chromium accepts. Without it, browsers repeat the preflight every few seconds.
  headers.set("Access-Control-Max-Age", "7200");
}

function errorResponse(error: ApiError): Response {
  return Response.json(
    { error: { code: error.code, message: error.message } },
    { status: error.status, headers: error.headers },
  );
}

function describe(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}
