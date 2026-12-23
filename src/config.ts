const DEVELOPMENT_JWT_SECRET = "development-only-secret-change-me";

export interface Config {
  environment: string;
  publicURL: string;
  clientURL: string;
  jwtSecret: Uint8Array;
  accessTokenTTL: number;
  refreshTokenTTL: number;
  allowedOrigins: string[];
  googleClientIDs: string[];
  googleClientSecret: string;
  resendAPIKey: string;
  emailFrom: string;
  logOneTimeLinks: boolean;
  maxSyncMutations: number;
  maxSyncChanges: number;
  /** 0 disables the byte budget. */
  maxSyncResponseBytes: number;
  /** Shared by retention and the cursor-expiry check, which must agree on it. */
  inactiveDeviceWindow: number;
}

/** Durations in Config are milliseconds. Throws listing every invalid setting. */
export function loadConfig(env: Partial<Record<keyof Env, unknown>>): Config {
  const problems: string[] = [];
  const text = (key: keyof Env, fallback = ""): string => {
    const value = env[key];
    return typeof value === "string" && value !== "" ? value : fallback;
  };
  const list = (key: keyof Env) => text(key).split(",").map((part) => part.trim()).filter((part) => part !== "");
  const positive = (key: keyof Env, value: number | null, kind: string, allowZero: boolean): number => {
    if (value === null) problems.push(`${key}: invalid ${kind}`);
    else if (value < 0 || (value === 0 && !allowZero)) problems.push(`${key} must be positive`);
    return value ?? 0;
  };
  const duration = (key: keyof Env, fallback: string, allowZero = false) =>
    positive(key, parseDuration(text(key, fallback)), "duration", allowZero);
  const integer = (key: keyof Env, fallback: string, allowZero = false) => {
    const raw = text(key, fallback);
    return positive(key, /^[+-]?\d+$/.test(raw) ? Number(raw) : null, "integer", allowZero);
  };

  // A Worker that forgot to set APP_ENV must fail closed, not run with development defaults.
  const environment = text("APP_ENV", "production");
  const rawSecret = text("JWT_SECRET");
  const config: Config = {
    environment,
    publicURL: text("PUBLIC_URL", "http://127.0.0.1:8787").replace(/\/+$/, ""),
    clientURL: text("CLIENT_URL", "cubetimer://auth").replace(/\/+$/, ""),
    jwtSecret: decodeSecret(rawSecret || DEVELOPMENT_JWT_SECRET),
    accessTokenTTL: duration("ACCESS_TOKEN_TTL", "15m"),
    refreshTokenTTL: duration("REFRESH_TOKEN_TTL", "720h"),
    allowedOrigins: list("ALLOWED_ORIGINS"),
    googleClientIDs: list("GOOGLE_CLIENT_IDS"),
    googleClientSecret: text("GOOGLE_CLIENT_SECRET"),
    resendAPIKey: text("RESEND_API_KEY"),
    emailFrom: text("EMAIL_FROM", "CubeTimer <noreply@localhost>"),
    logOneTimeLinks: text("LOG_ONE_TIME_LINKS", "false") === "true",
    maxSyncMutations: integer("MAX_SYNC_MUTATIONS", "500"),
    maxSyncChanges: integer("MAX_SYNC_CHANGES", "1000"),
    maxSyncResponseBytes: integer("MAX_SYNC_RESPONSE_BYTES", "524288", true),
    inactiveDeviceWindow: duration("INACTIVE_DEVICE_WINDOW", "2160h", true) || 90 * 24 * 3_600_000,
  };

  if (environment === "production") {
    if (rawSecret === "") problems.push("JWT_SECRET must be set in production (openssl rand -base64 48)");
    else if (rawSecret === DEVELOPMENT_JWT_SECRET) {
      problems.push("JWT_SECRET must not use the development default in production (openssl rand -base64 48)");
    } else if (config.jwtSecret.byteLength < 32) {
      problems.push("JWT_SECRET must decode to at least 32 bytes in production");
    }
    if (config.logOneTimeLinks) problems.push("LOG_ONE_TIME_LINKS must be false in production");
  }
  if (problems.length > 0) throw new Error(problems.join("; "));
  return config;
}

/** Secrets are base64 when they parse as such, otherwise raw text. */
function decodeSecret(value: string): Uint8Array {
  if (value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  }
  return new TextEncoder().encode(value);
}

const UNIT_MILLIS: Record<string, number> = {
  ns: 1e-6, us: 1e-3, "µs": 1e-3, ms: 1, s: 1000, m: 60_000, h: 3_600_000,
};

/** Parses durations such as "15m", "720h" or "1h30m" to milliseconds. */
function parseDuration(value: string): number | null {
  if (/^[+-]?0$/.test(value)) return 0;
  const m = /^([+-]?)((?:(?:\d+\.?\d*|\.\d+)(?:ns|us|µs|ms|s|m|h))+)$/.exec(value);
  if (!m) return null;
  let total = 0;
  for (const [, amount, unit] of m[2]!.matchAll(/(\d+\.?\d*|\.\d+)(ns|us|µs|ms|s|m|h)/g)) {
    total += Number(amount) * UNIT_MILLIS[unit!]!;
  }
  return m[1] === "-" ? -total : total;
}
