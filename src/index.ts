import { cleanTelemetry } from "./admin/telemetry.ts";
import { handleRequest } from "./app.ts";
import { loadConfig } from "./config.ts";
import { runRetention } from "./sync/retention.ts";

export default {
  fetch: handleRequest,

  async scheduled(controller, env) {
    const config = loadConfig(env);
    const results = await Promise.allSettled([
      runRetention(env.DB, config, controller.scheduledTime),
      cleanTelemetry(env.DB, controller.scheduledTime),
    ]);
    const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    // Rejecting marks the cron run as failed in the dashboard.
    if (failures.length > 0) throw new AggregateError(failures, `scheduled maintenance failed: ${failures.join("; ")}`);
  },
} satisfies ExportedHandler<Env>;
