import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(import.meta.dirname, "migrations")),
          APP_ENV: "development",
          PUBLIC_URL: "https://sync.example.test",
          CLIENT_URL: "cubetimer://auth",
          ALLOWED_ORIGINS: "https://app.example.test",
          GOOGLE_CLIENT_IDS: "test-client",
          GOOGLE_CLIENT_SECRET: "test-google-secret",
          JWT_SECRET: "integration-secret-that-is-at-least-32-bytes",
          RESEND_API_KEY: "",
          LOG_ONE_TIME_LINKS: "true",
        },
      },
    })),
  ],
  test: { setupFiles: ["./test/setup.ts"], include: ["test/**/*.test.ts"] },
});
