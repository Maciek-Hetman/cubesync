import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, type MockInstance, vi } from "vitest";
import { sendPasswordReset, sendVerification } from "../src/auth/mailer.ts";
import { config } from "./helpers.ts";

const send = vi.fn<(message: EmailMessageBuilder) => Promise<EmailSendResult>>();
const deps = {
  env: { ...env, EMAIL: { send } as unknown as SendEmail },
  config: { ...config, logOneTimeLinks: false, emailFrom: "noreply@example.test" },
};

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  send.mockReset().mockResolvedValue({ messageId: "1" });
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

it("sends the verification email", async () => {
  await sendVerification(deps, "cube@example.test", "a+b/c");
  expect(send).toHaveBeenCalledExactlyOnceWith({
    from: { name: "CubeTimer", email: "noreply@example.test" },
    to: "cube@example.test",
    subject: "Verify your CubeTimer account",
    text: "Open this link to verify your email:\n\ncubetimer://auth/verify-email?token=a%2Bb%2Fc",
  });
  expect(warn).not.toHaveBeenCalled();
});

it("sends the password reset email", async () => {
  await sendPasswordReset(deps, "cube@example.test", "token");
  expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    subject: "Reset your CubeTimer password",
    text: "Open this link to reset your password:\n\ncubetimer://auth/reset-password?token=token",
  }));
});

it("sends a message that the real binding accepts", async () => {
  await expect(sendVerification({ ...deps, env }, "cube@example.test", "token")).resolves.toBeUndefined();
});

it("reports the code of a refused message without exposing the email", async () => {
  send.mockRejectedValue(Object.assign(new Error("cube@example.test the-token"), { code: "E_RECIPIENT_SUPPRESSED" }));
  const error = await sendVerification(deps, "cube@example.test", "the-token").catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain("E_RECIPIENT_SUPPRESSED");
  expect((error as Error).stack).not.toMatch(/the-token|cube@example/);
  expect((error as Error).cause).toBeUndefined();

  send.mockRejectedValue(new TypeError("the-token"));
  await expect(sendVerification(deps, "cube@example.test", "the-token")).rejects.toThrow(/unknown error$/);
});

it("logs the link instead of sending it when that is enabled", async () => {
  await sendVerification({ ...deps, config }, "cube@example.test", "token");
  expect(warn).toHaveBeenCalledExactlyOnceWith({
    message: "development_one_time_link", recipient: "cube@example.test", subject: "Verify your CubeTimer account",
    url: "cubetimer://auth/verify-email?token=token",
  });
  expect(send).not.toHaveBeenCalled();
});
