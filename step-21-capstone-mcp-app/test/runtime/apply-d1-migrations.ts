import { applyD1Migrations, env } from "cloudflare:test";

const testEnv = env as unknown as {
  learn_mcp_step_21_auth: D1Database;
  TEST_MIGRATIONS?: Parameters<typeof applyD1Migrations>[1];
};

if (!Array.isArray(testEnv.TEST_MIGRATIONS) || testEnv.TEST_MIGRATIONS.length === 0) {
  throw new Error("TEST_MIGRATIONS binding is missing; cannot initialize local D1 Better Auth schema.");
}

await applyD1Migrations(testEnv.learn_mcp_step_21_auth, testEnv.TEST_MIGRATIONS);
