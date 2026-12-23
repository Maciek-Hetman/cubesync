import { adminRoutes } from "./admin/routes.ts";
import { authRoutes } from "./auth/routes.ts";
import type { Route } from "./http.ts";
import { ApiError } from "./http.ts";
import { historyRoutes } from "./sync/history.ts";
import { syncRoutes } from "./sync/routes.ts";
import { statsRoutes } from "./sync/stats.ts";

const READINESS_TIMEOUT_MS = 2000;

export const routes: Route[] = [
  { method: "GET", path: "/health/live", handler: () => Response.json({ status: "ok" }) },
  { method: "GET", path: "/health/ready", handler: ({ env }) => ready(env.DB) },
  { method: "GET", path: "/v1", handler: () => Response.json({ name: "CubeTimer Sync API", version: "v1" }) },
  ...authRoutes,
  ...syncRoutes,
  ...historyRoutes,
  ...statsRoutes,
  ...adminRoutes,
];

async function ready(db: D1Database): Promise<Response> {
  try {
    await Promise.race([
      db.prepare("SELECT 1 FROM users LIMIT 1").run(),
      scheduler.wait(READINESS_TIMEOUT_MS).then(() => {
        throw new Error("readiness check timed out");
      }),
    ]);
  } catch (error) {
    console.error({ message: "readiness_failed", error: String(error) });
    throw new ApiError(503, "not_ready", "database is unavailable");
  }
  return Response.json({ status: "ready" });
}
