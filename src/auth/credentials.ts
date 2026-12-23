// Email and password rules shared by the Worker and scripts/create-admin.ts.
// The script runs in plain Node, so nothing here may import WASM or Workers APIs.

import type { computeHash } from "argon2id/lib/setup.js";
import { ApiError, byteLength } from "../http.ts";

export const ARGON2ID_PARAMS = { memorySize: 64 * 1024, passes: 3, parallelism: 2, tagLength: 32 } as const;
export const SALT_BYTES = 16;

export function normalizeEmail(value: string): string {
  return value.trim().toLowerCase();
}

// A bare RFC 5322 address made of dot-atoms, where an atom may contain any non-ASCII character.
const ATOM = String.raw`[^\0-\x20\x7f()<>[\]:;@\\,".]+`;
const EMAIL = new RegExp(`^${ATOM}(\\.${ATOM})*@${ATOM}(\\.${ATOM})*$`);

/** Expects a normalized email. */
export function isValidEmail(value: string): boolean {
  return byteLength(value) <= 254 && EMAIL.test(value);
}

/** Throws ApiError invalid_password when a new password is not acceptable. */
export function validatePassword(password: string): void {
  const length = byteLength(password);
  if (length < 10) throw new ApiError(400, "invalid_password", "password must contain at least 10 characters");
  if (length > 128) throw new ApiError(400, "invalid_password", "password cannot exceed 128 characters");
}

/** Hashes a password with a fresh salt into a PHC string: $argon2id$v=19$m=65536,t=3,p=2$<salt>$<tag>. */
export function hashPasswordWith(argon2id: computeHash, password: string): string {
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const tag = argon2id({ ...ARGON2ID_PARAMS, password: new TextEncoder().encode(password), salt });
  const { memorySize, passes, parallelism } = ARGON2ID_PARAMS;
  return `$argon2id$v=19$m=${memorySize},t=${passes},p=${parallelism}$${encodeBase64(salt)}$${encodeBase64(tag)}`;
}

/** Standard base64 without padding, as PHC strings use it. */
function encodeBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/=+$/, "");
}
