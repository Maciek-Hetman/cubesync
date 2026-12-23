import type { AuthedContext, Route } from "../http.ts";

export const statsRoutes: Route[] = [
  {
    method: "GET", path: "/v1/stats", auth: "verified", handler: getStats,
    failureMessage: "statistics could not be computed",
  },
];

/** Marks a DNF in a list of times; it sorts after every real time. */
export const DNF = Infinity;

interface Summary {
  total_count: number;
  counted_count: number;
  min_ms: number;
  max_ms: number;
  mean_ms: number;
  variance: number;
  total_ms: number;
}

// The effective time of a solve: +2 adds two seconds, and a DNF has none.
const EFFECTIVE_MS = `CASE penalty WHEN 'dnf' THEN NULL WHEN 'plus_two' THEN duration_ms + 2000 ELSE duration_ms END`;
const LIVE_SOLVES = `FROM solves WHERE user_id = ?1 AND deleted_at IS NULL AND (?2 = '' OR event = ?2)`;

async function getStats({ env, url, user }: AuthedContext): Promise<Response> {
  const event = url.searchParams.get("event") ?? "";
  // SQLite has no STDDEV_POP, so the variance takes a second pass once the mean is known. MATERIALIZED makes
  // that pass reuse the times instead of reading the solves again.
  const summaryQuery = env.DB.prepare(
    `WITH times AS MATERIALIZED (SELECT ${EFFECTIVE_MS} AS ms ${LIVE_SOLVES})
     SELECT count(*) AS total_count, count(ms) AS counted_count,
       coalesce(min(ms), 0) AS min_ms, coalesce(max(ms), 0) AS max_ms, coalesce(avg(ms), 0) AS mean_ms,
       coalesce(avg((ms - mean) * (ms - mean)), 0) AS variance, coalesce(sum(ms), 0) AS total_ms
     FROM times, (SELECT avg(ms) AS mean FROM times)`,
  ).bind(user.userId, event);
  const latestQuery = env.DB.prepare(
    `SELECT ${EFFECTIVE_MS} AS ms ${LIVE_SOLVES} ORDER BY solved_at DESC, id DESC LIMIT 100`,
  ).bind(user.userId, event);

  const [summaries, latest] = await env.DB.batch<Summary | { ms: number | null }>([summaryQuery, latestQuery]) as [
    D1Result<Summary>, D1Result<{ ms: number | null }>,
  ];
  const summary = summaries.results[0];
  if (!summary) throw new Error("statistics query returned no row");
  const times = latest.results.map(({ ms }) => ms ?? DNF);

  const averages: Record<string, number> = {};
  const dnfAverages: string[] = [];
  for (const n of [5, 12, 50, 100]) {
    const average = averageOf(times, n);
    if (average === DNF) dnfAverages.push(`ao${n}`);
    else if (average !== null) averages[`ao${n}`] = average;
  }
  return Response.json({
    total_count: summary.total_count,
    counted_count: summary.counted_count,
    dnf_count: summary.total_count - summary.counted_count,
    min_ms: summary.min_ms,
    max_ms: summary.max_ms,
    mean_ms: summary.mean_ms,
    stddev_ms: Math.sqrt(summary.variance),
    total_ms: summary.total_ms,
    ...averages,
    dnf_averages: dnfAverages,
  });
}

/**
 * The WCA average of the first `n` times: drops the best and worst 5% (rounded
 * up) and averages the rest to the nearest millisecond. Returns DNF when a DNF
 * survives the trimming, and null when there are fewer than `n` times.
 */
export function averageOf(times: readonly number[], n: number): number | null {
  if (times.length < n) return null;
  const trim = Math.ceil(n / 20);
  const counted = times.slice(0, n).sort((a, b) => a - b).slice(trim, n - trim);
  return Math.round(counted.reduce((sum, ms) => sum + ms, 0) / counted.length);
}
