import type { Context } from "../http.ts";

type Deps = Pick<Context, "env" | "config">;

export async function sendVerification(deps: Deps, email: string, token: string): Promise<void> {
  const link = `${deps.config.clientURL}/verify-email?token=${encodeURIComponent(token)}`;
  await send(deps, email, "Verify your CubeTimer account", "Open this link to verify your email:", link);
}

export async function sendPasswordReset(deps: Deps, email: string, token: string): Promise<void> {
  const link = `${deps.config.clientURL}/reset-password?token=${encodeURIComponent(token)}`;
  await send(deps, email, "Reset your CubeTimer password", "Open this link to reset your password:", link);
}

async function send({ env, config }: Deps, recipient: string, subject: string, intro: string, link: string) {
  if (config.logOneTimeLinks) {
    console.warn({ message: "development_one_time_link", recipient, subject, url: link });
    return;
  }
  try {
    await env.EMAIL.send({
      from: { name: "CubeTimer", email: config.emailFrom }, to: recipient, subject, text: `${intro}\n\n${link}`,
    });
  } catch (error) {
    // Only the code: this error is logged, and the message may repeat parts of the email.
    const code = error instanceof Error && "code" in error ? error.code : "unknown error";
    throw new Error(`Cloudflare Email Service refused the message: ${code}`);
  }
}
