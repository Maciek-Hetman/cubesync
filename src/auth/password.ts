import noSIMD from "argon2id/dist/no-simd.wasm";
import simd from "argon2id/dist/simd.wasm";
import setupWasm, { type computeHash } from "argon2id/lib/setup.js";
import { ARGON2ID_PARAMS, hashPasswordWith } from "./credentials.ts";

// The library throws for anything shorter, but a login attempt may carry any password.
const MIN_LIBRARY_PASSWORD_BYTES = 8;

/** Random salt and tag. Verified when no hash is stored, so that unknown emails take as long as known ones. */
export const DUMMY_HASH =
  "$argon2id$v=19$m=65536,t=3,p=2$TvB1pXkK0c4vYwq0m5n6Rw$q0rXo7Vb3m5u1n9sYk2cJ8hTz4eWg6LfPaDxQiRvUtM";

let hasher: Promise<computeHash> | undefined;

/**
 * One instance per isolate: it holds 65 MB of the isolate's 128 MB. Hashing is
 * synchronous, so concurrent requests cannot interleave on its memory.
 */
function loadHasher(): Promise<computeHash> {
  // Synchronous instantiation keeps this shared promise from depending on the request that created it.
  const loader = (module: WebAssembly.Module) => (imports: WebAssembly.Imports) =>
    ({ module, instance: new WebAssembly.Instance(module, imports) });
  hasher ??= setupWasm(loader(simd), loader(noSIMD)).catch((error: unknown) => {
    hasher = undefined;
    throw error;
  });
  return hasher;
}

/** Hashes a password into a PHC string. */
export async function hashPassword(password: string): Promise<string> {
  return hashPasswordWith(await loadHasher(), password);
}

/** Reports whether the password matches. A malformed or unreasonably expensive hash matches nothing. */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parseHash(encoded);
  if (!parsed) return false;
  const { tag, ...params } = parsed;
  const argon2id = await loadHasher();
  const bytes = new TextEncoder().encode(password);
  const tooShort = bytes.byteLength < MIN_LIBRARY_PASSWORD_BYTES;
  const actual = argon2id({
    ...params,
    password: tooShort ? new Uint8Array(MIN_LIBRARY_PASSWORD_BYTES) : bytes,
    tagLength: tag.byteLength,
  });
  return crypto.subtle.timingSafeEqual(actual, tag) && !tooShort;
}

const PHC = /^\$argon2id\$v=19\$m=(\d{1,5}),t=(\d{1,2}),p=(\d{1,2})\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

function parseHash(encoded: string) {
  const match = PHC.exec(encoded);
  if (!match) return null;
  const [memorySize, passes, parallelism] = match.slice(1, 4).map(Number) as [number, number, number];
  const salt = decodeBase64(match[4]!);
  const tag = decodeBase64(match[5]!);
  if (!salt || !tag) return null;
  // More memory than the current parameters would grow the shared instance for good.
  const reasonable = parallelism >= 1 && parallelism <= 16 && passes >= 1 && passes <= 10 &&
    memorySize >= 8 * parallelism && memorySize <= ARGON2ID_PARAMS.memorySize &&
    salt.byteLength >= 8 && salt.byteLength <= 64 && tag.byteLength >= 16 && tag.byteLength <= 64;
  return reasonable ? { memorySize, passes, parallelism, salt, tag } : null;
}

function decodeBase64(text: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}
