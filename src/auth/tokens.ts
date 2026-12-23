import { base64url, jwtVerify, SignJWT } from "jose";
import type { Config } from "../config.ts";
import type { Principal } from "../http.ts";
import { parseUUID } from "../uuid.ts";

const AUDIENCE = "cubetimer-clients";

export async function issueAccessToken(config: Config, user: Principal, now = Date.now()): Promise<string> {
  const issuedAt = Math.floor(now / 1000);
  return new SignJWT({ email_verified: user.emailVerified, user_role: user.role || "user" })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(config.publicURL)
    .setSubject(user.userId)
    .setAudience([AUDIENCE])
    .setExpirationTime(Math.floor((now + config.accessTokenTTL) / 1000))
    .setIssuedAt(issuedAt)
    .setNotBefore(issuedAt - 5)
    .setJti(crypto.randomUUID())
    .sign(config.jwtSecret);
}

/** Verifies an access token; throws when it is not valid. */
export async function parseAccessToken(config: Config, raw: string): Promise<Principal> {
  const { payload } = await jwtVerify(raw, config.jwtSecret, {
    algorithms: ["HS256"],
    issuer: config.publicURL,
    audience: AUDIENCE,
    requiredClaims: ["exp"],
  });
  const userId = parseUUID(payload.sub ?? "");
  if (userId === null) throw new Error("invalid access token subject");
  return {
    userId,
    emailVerified: payload.email_verified === true,
    role: typeof payload.user_role === "string" && payload.user_role !== "" ? payload.user_role : "user",
  };
}

/** Opaque refresh and one-time tokens. Only the hash is ever stored. */
export async function randomToken(): Promise<{ raw: string; hash: string }> {
  const raw = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
  return { raw, hash: await tokenHash(raw) };
}

export async function tokenHash(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
