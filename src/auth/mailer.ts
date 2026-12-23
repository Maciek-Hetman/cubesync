import type { Config } from "../config.ts";

const RESEND_URL = "https://api.resend.com/emails";
const TIMEOUT_MS = 10_000;

export async function sendVerification(config: Config, email: string, token: string): Promise<void> {
  const link = `${config.clientURL}/verify-email?token=${encodeURIComponent(token)}`;
  await send(config, email, "Verify your CubeTimer account", "Open this link to verify your email:", link);
}

export async function sendPasswordReset(config: Config, email: string, token: string): Promise<void> {
  const link = `${config.clientURL}/reset-password?token=${encodeURIComponent(token)}`;
  await send(config, email, "Reset your CubeTimer password", "Open this link to reset your password:", link);
}

async function send(config: Config, recipient: string, subject: string, intro: string, link: string): Promise<void> {
  if (config.resendAPIKey === "") {
    if (!config.logOneTimeLinks) throw new Error("RESEND_API_KEY is required when one-time link logging is disabled");
    console.warn({ message: "development_one_time_link", recipient, subject, url: link });
    return;
  }
  const response = await fetch(RESEND_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.resendAPIKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: config.emailFrom, to: recipient, subject, text: `${intro}\n\n${link}` }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  await response.body?.cancel();
  // Only the status: this error is logged, and the provider may echo the request.
  if (!response.ok) throw new Error(`Resend answered with status ${response.status}`);
}
