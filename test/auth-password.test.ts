import { afterEach, describe, expect, it, vi } from "vitest";
import { isValidEmail, validatePassword } from "../src/auth/credentials.ts";
import { DUMMY_HASH, hashPassword, verifyPassword } from "../src/auth/password.ts";

// Read from password_credentials after registering on the Go server.
const GO_HASH = "$argon2id$v=19$m=65536,t=3,p=2$Hw0f75ChhRiYc6YSC4Fnmg$i2LTrI7JYausdkNHuOBB5gumwym/5vRkBs7kIX6cXlo";
const GO_HASH_UTF8 =
  "$argon2id$v=19$m=65536,t=3,p=2$akBZ0oCMoL2LcFNMj4qCFA$3e8MG9K4UUO0BA3tKAllOQJimuDBEfOXqSLvfVbOpAg";
const PASSWORD = "correct horse battery staple";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("password hashing", () => {
  it("verifies hashes created by the Go server", async () => {
    expect(await verifyPassword(PASSWORD, GO_HASH)).toBe(true);
    expect(await verifyPassword("zażółć gęślą jaźń 🧊", GO_HASH_UTF8)).toBe(true);
    expect(await verifyPassword("correct horse battery stapl", GO_HASH)).toBe(false);
  });

  it("round-trips with a fresh salt and the production parameters", async () => {
    const [first, second] = [await hashPassword(PASSWORD), await hashPassword(PASSWORD)];
    expect(first).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=2\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(second).not.toBe(first);
    expect(await verifyPassword(PASSWORD, first)).toBe(true);
    expect(await verifyPassword("wrong password", first)).toBe(false);
  });

  it("stays correct when verifications share the instance concurrently", async () => {
    const passwords = [PASSWORD, "wrong password", PASSWORD];
    const results = await Promise.all(passwords.map((password) => verifyPassword(password, GO_HASH)));
    expect(results).toEqual([true, false, true]);
  });

  // The comparison runs only after the hash was computed.
  it.each(["", "short", "1234567"])("spends a real verification on the short password %j", async (password) => {
    const compare = vi.spyOn(crypto.subtle, "timingSafeEqual");
    expect(await verifyPassword(password, GO_HASH)).toBe(false);
    expect(compare).toHaveBeenCalledOnce();
  });

  it("does not accept a short password for a hash of its stand-in", async () => {
    const standIn = await hashPassword("\0".repeat(8));
    expect(await verifyPassword("\0".repeat(8), standIn)).toBe(true);
    expect(await verifyPassword("short", standIn)).toBe(false);
  });

  it("spends a real verification on the dummy hash", async () => {
    const compare = vi.spyOn(crypto.subtle, "timingSafeEqual");
    expect(await verifyPassword(PASSWORD, DUMMY_HASH)).toBe(false);
    expect(compare).toHaveBeenCalledOnce();
  });

  it.each([
    ["an empty string", ""],
    ["another format", "not-an-argon-hash"],
    ["argon2i", GO_HASH.replace("argon2id", "argon2i")],
    ["another version", GO_HASH.replace("v=19", "v=16")],
    ["too much memory", GO_HASH.replace("m=65536", "m=65537")],
    ["too many passes", GO_HASH.replace("t=3", "t=11")],
    ["zero passes", GO_HASH.replace("t=3", "t=0")],
    ["zero lanes", GO_HASH.replace("p=2", "p=0")],
    ["less memory than its lanes need", GO_HASH.replace("m=65536", "m=8")],
    ["a truncated tag", GO_HASH.slice(0, -40)],
    ["invalid base64", GO_HASH.replace("i2LT", "i2L-")],
    ["an impossible base64 length", GO_HASH.slice(0, -2)],
    ["an extra field", `${GO_HASH}$`],
  ])("matches nothing for %s", async (_, hash) => {
    const compare = vi.spyOn(crypto.subtle, "timingSafeEqual");
    expect(await verifyPassword(PASSWORD, hash)).toBe(false);
    expect(compare).not.toHaveBeenCalled();
  });
});

it("limits new passwords to 10 to 128 UTF-8 bytes", () => {
  const tooShort = "password must contain at least 10 characters";
  const tooLong = "password cannot exceed 128 characters";
  expect(() => validatePassword("a".repeat(9))).toThrow(tooShort);
  expect(() => validatePassword("a".repeat(129))).toThrow(tooLong);
  expect(() => validatePassword("é".repeat(65))).toThrow(tooLong);
  for (const password of ["a".repeat(10), "é".repeat(5), "a".repeat(128)]) {
    expect(() => validatePassword(password)).not.toThrow();
  }
});

describe("email validation", () => {
  it.each([
    "", "plain", "@example.test", "a@", "a b@example.test", ".a@example.test", "a..b@example.test", "a.@example.test",
    "a@.test", "a@test.", "a@b@example.test", "Name <a@example.test>", '"a"@example.test', "a@example.test (note)",
    "a,b@example.test", "a\0@example.test", "a\n@example.test", `${"a".repeat(242)}@example.test`,
  ])("rejects %j", (email) => expect(isValidEmail(email)).toBe(false));

  it.each([
    "a+b!#$%&'*/=?^_`{|}~-@example.test", "zażółć@example.test", "a@localhost", "a.b.c@d.e.f",
    `${"a".repeat(241)}@example.test`,
  ])("accepts %j", (email) => expect(isValidEmail(email)).toBe(true));
});
