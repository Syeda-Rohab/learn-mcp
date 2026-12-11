import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE ??=
  "postgresql://test:test@127.0.0.1:5432/neondb";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
  "postgresql://test:test@127.0.0.1:5432/neondb_enterprise";

export default defineConfig({
  plugins: [
    cloudflareTest({
      remoteBindings: false,
      wrangler: {
        configPath: "./wrangler.jsonc",
      },
      miniflare: {
        bindings: {
          BETTER_AUTH_SECRET: "vitest-local-secret-placeholder-32chars",
          REQUEST_STATE_HMAC_SECRET: "vitest-hmac-secret-placeholder-32chars",
          USE_TEST_EMBEDDER: "1",
        },
      },
    }),
  ],
  test: {
    include: ["test/runtime/**/*.test.ts"],
  },
});
