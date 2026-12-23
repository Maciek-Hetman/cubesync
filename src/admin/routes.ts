import { ApiError, type AuthedContext, type Route } from "../http.ts";
import { parseInt64 } from "../integer.ts";
import { formatTimestamp, parseTimestamp, timestampFromMillis, ZERO_TIME } from "../time.ts";
import { listErrors, overview, requestSeries, requestTypes, resolveRange, type StatsRange } from "./service.ts";

export const adminRoutes: Route[] = [
  { method: "GET", path: "/v1/admin/stats/overview", auth: "admin", handler: getOverview },
  { method: "GET", path: "/v1/admin/stats/requests", auth: "admin", handler: getRequests },
  { method: "GET", path: "/v1/admin/stats/request-types", auth: "admin", handler: getRequestTypes },
  { method: "GET", path: "/v1/admin/stats/errors", auth: "admin", handler: getErrors },
];

const DEFAULT_ERROR_LIMIT = 50n;
const MAX_ERROR_LIMIT = 100n;
const MAX_INT64 = 2n ** 63n - 1n;

async function getOverview({ env }: AuthedContext): Promise<Response> {
  return Response.json(await overview(env.DB, Date.now()));
}

async function getRequests({ env, url }: AuthedContext): Promise<Response> {
  const range = parseRange(url.searchParams);
  return Response.json({ ...rangeToJSON(range), points: await requestSeries(env.DB, range) });
}

async function getRequestTypes({ env, url }: AuthedContext): Promise<Response> {
  const range = parseRange(url.searchParams);
  return Response.json({ ...rangeToJSON(range), types: await requestTypes(env.DB, range) });
}

async function getErrors({ env, url }: AuthedContext): Promise<Response> {
  const query = url.searchParams;
  const before = optionalTime(query, "before", "invalid_cursor");
  const beforeId = optionalInteger(query, "before_id", 0n);
  if (beforeId === null) throw new ApiError(400, "invalid_cursor", "before_id must be an integer");
  const limit = optionalInteger(query, "limit", DEFAULT_ERROR_LIMIT);
  if (limit === null || limit < 1n || limit > MAX_ERROR_LIMIT) {
    throw new ApiError(400, "invalid_limit", "limit must be an integer between 1 and 100");
  }
  return Response.json(await listErrors(
    env.DB, before ?? timestampFromMillis(Date.now()), beforeId === 0n ? MAX_INT64 : beforeId, Number(limit),
  ));
}

function parseRange(query: URLSearchParams): StatsRange {
  const from = optionalTime(query, "from", "invalid_range");
  const to = optionalTime(query, "to", "invalid_range");
  return resolveRange(Date.now(), from, to, query.get("interval") ?? "");
}

function rangeToJSON({ from, to, interval }: StatsRange) {
  return { from: formatTimestamp(from), to: formatTimestamp(to), interval };
}

/** An absent or empty parameter reads as null, and so does year 1, the API's zero time. */
function optionalTime(query: URLSearchParams, name: string, code: string): string | null {
  const raw = query.get(name);
  if (!raw) return null;
  const parsed = parseTimestamp(raw);
  if (parsed === null) throw new ApiError(400, code, `${name} must be an RFC3339 timestamp`);
  return parsed === ZERO_TIME ? null : parsed;
}

/** Returns `fallback` for an absent or empty parameter and null for a malformed one. */
function optionalInteger(query: URLSearchParams, name: string, fallback: bigint): bigint | null {
  const raw = query.get(name);
  return raw ? parseInt64(raw) : fallback;
}
