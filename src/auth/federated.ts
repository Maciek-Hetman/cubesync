import { createRemoteJWKSet, errors, type JWTPayload, jwtVerify } from "jose";
import type { Config } from "../config.ts";
import { ApiError } from "../http.ts";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const TOKEN_TIMEOUT_MS = 10_000;
// Google documents both spellings.
const ISSUERS = ["https://accounts.google.com", "accounts.google.com"];

// Shared by all requests, so that Google's keys are fetched once per isolate and not per login.
const googleKeys = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"));

// Failures caused by the token itself. Anything else, such as a failed key fetch, is ours.
const INVALID_TOKEN_ERRORS = [
  errors.JWSInvalid,
  errors.JWTInvalid,
  errors.JWTExpired,
  errors.JWTClaimValidationFailed,
  errors.JWSSignatureVerificationFailed,
  errors.JOSEAlgNotAllowed,
  errors.JOSENotSupported,
  errors.JWKSNoMatchingKey,
  errors.JWKSMultipleMatchingKeys,
];

export interface FederatedInput {
  idToken: string;
  code: string;
  clientId: string;
  redirectURI: string;
  codeVerifier: string;
  nonce: string;
}

/** A provider account whose email the provider has verified. */
export interface FederatedIdentity {
  subject: string;
  email: string;
}

/** Validates the provider's ID token, first exchanging an authorization code for it when none was sent. */
export async function verifyIdentity(
  config: Config, provider: string, input: FederatedInput,
): Promise<FederatedIdentity> {
  if (input.nonce === "") throw invalidToken("nonce is required");
  const allowedClientIds = provider === "google" ? config.googleClientIDs : [];
  if (!allowedClientIds.includes(input.clientId)) throw invalidToken("client_id is not allowed");
  const idToken = input.idToken || await exchangeCode(config, input);
  if (idToken === "") throw invalidToken("id_token or code is required");

  const claims = await verifySignedToken(idToken);
  const email = claims.email ?? "";
  if (typeof email !== "string") throw invalidToken("identity claims are invalid");
  if (![claims.aud].flat().includes(input.clientId) || claims.nonce !== input.nonce) {
    throw invalidToken("identity token audience or nonce is invalid");
  }
  const verified = claims.email_verified === true || claims.email_verified === "true";
  if (!claims.sub || email === "" || !verified) throw invalidToken("provider must supply a verified email");
  return { subject: claims.sub, email: email.trim().toLowerCase() };
}

async function verifySignedToken(idToken: string): Promise<JWTPayload> {
  try {
    const { payload } = await jwtVerify(idToken, googleKeys, {
      algorithms: ["RS256"], issuer: ISSUERS, requiredClaims: ["exp"],
    });
    return payload;
  } catch (error) {
    if (INVALID_TOKEN_ERRORS.some((type) => error instanceof type)) throw invalidToken("identity token is invalid");
    throw error;
  }
}

/** Returns the ID token, or an empty string when Google sent none. */
async function exchangeCode(config: Config, input: FederatedInput): Promise<string> {
  if (input.code === "" || input.redirectURI === "" || input.codeVerifier === "") {
    throw new ApiError(401, "invalid_social_code", "code, redirect_uri, and code_verifier are required");
  }
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectURI,
    code_verifier: input.codeVerifier,
    client_id: input.clientId,
  });
  // Mobile clients are public OAuth clients and have no secret.
  if (config.googleClientSecret !== "") form.set("client_secret", config.googleClientSecret);
  let tokens: { access_token?: unknown; id_token?: unknown; error?: unknown } | null;
  try {
    const response = await fetch(TOKEN_URL, {
      method: "POST", body: form, signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
    });
    tokens = await response.json();
    if (!response.ok || !tokens?.access_token || tokens.error) throw new Error("no token was issued");
  } catch {
    throw new ApiError(401, "invalid_social_code", "authorization code exchange failed");
  }
  return typeof tokens.id_token === "string" ? tokens.id_token : "";
}

function invalidToken(message: string): ApiError {
  return new ApiError(401, "invalid_social_token", message);
}
