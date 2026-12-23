import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { sendPasswordReset, sendVerification } from "../src/auth/mailer.ts";
import { config } from "./helpers.ts";

const withKey = { ...config, resendAPIKey: "re_secret", emailFrom: "CubeTimer <noreply@example.test>" };

let fetchMock: MockInstance<typeof fetch>;
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ id: "1" }));
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("sends the verification email through Resend", async () => {
  await sendVerification(withKey, "cube@example.test", "a+b/c");
  expect(fetchMock).toHaveBeenCalledOnce();
  const request = new Request(...fetchMock.mock.calls[0]!);
  expect([request.method, request.url]).toEqual(["POST", "https://api.resend.com/emails"]);
  expect(request.headers.get("Authorization")).toBe("Bearer re_secret");
  expect(request.headers.get("Content-Type")).toBe("application/json");
  expect(await request.json()).toEqual({
    from: "CubeTimer <noreply@example.test>",
    to: "cube@example.test",
    subject: "Verify your CubeTimer account",
    text: "Open this link to verify your email:\n\ncubetimer://auth/verify-email?token=a%2Bb%2Fc",
  });
  expect(warn).not.toHaveBeenCalled();
});

it("sends the password reset email through Resend", async () => {
  await sendPasswordReset(withKey, "cube@example.test", "token");
  expect(await new Request(...fetchMock.mock.calls[0]!).json()).toMatchObject({
    subject: "Reset your CubeTimer password",
    text: "Open this link to reset your password:\n\ncubetimer://auth/reset-password?token=token",
  });
});

it("fails on a rejected delivery without exposing the token or the key", async () => {
  fetchMock.mockResolvedValue(Response.json({ message: "bad re_secret the-token" }, { status: 422 }));
  const error = await sendVerification(withKey, "cube@example.test", "the-token").catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain("422");
  expect((error as Error).stack).not.toMatch(/the-token|re_secret/);
});

it("limits how long a delivery may take", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  await sendVerification(withKey, "cube@example.test", "token");
  expect(timeout).toHaveBeenCalledWith(10_000);
  expect(fetchMock.mock.calls[0]![1]!.signal).toBe(timeout.mock.results[0]!.value);
});

it("logs the link only when that is enabled and no key is set", async () => {
  await sendVerification(config, "cube@example.test", "token");
  expect(warn).toHaveBeenCalledExactlyOnceWith({
    message: "development_one_time_link", recipient: "cube@example.test", subject: "Verify your CubeTimer account",
    url: "cubetimer://auth/verify-email?token=token",
  });
  warn.mockClear();
  await expect(sendVerification({ ...config, logOneTimeLinks: false }, "cube@example.test", "token"))
    .rejects.toThrow("RESEND_API_KEY is required");
  expect(warn).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
