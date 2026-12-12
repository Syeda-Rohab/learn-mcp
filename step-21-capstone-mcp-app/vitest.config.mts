import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/neondb";

export default defineConfig(async () => {
  const migrationsPath = path.join(import.meta.dirname, "db/d1-migrations");
  const d1Migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        remoteBindings: false,
        wrangler: {
          configPath: "./wrangler.jsonc",
        },
        miniflare: {
          d1Databases: {
            learn_mcp_step_21_auth: "local-step-21-auth-test-db",
          },
          bindings: {
            BETTER_AUTH_SECRET: "vitest-local-secret-placeholder-32chars",
            REQUEST_STATE_HMAC_SECRET: "vitest-hmac-secret-placeholder-32chars",
            USE_TEST_EMBEDDER: "1",
            TEST_MIGRATIONS: d1Migrations,
          },
        },
      }),
    ],
    test: {
      include: ["test/runtime/**/*.test.ts"],
      setupFiles: ["./test/runtime/apply-d1-migrations.ts"],
    },
  };
});
