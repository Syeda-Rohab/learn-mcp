import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const REQUIRED_BETTER_AUTH_TABLES = [
  "user",
  "session",
  "account",
  "verification",
  "jwks",
  "oauthClient",
  "oauthResource",
  "oauthClientResource",
  "oauthRefreshToken",
  "oauthAccessToken",
  "oauthConsent",
  "oauthClientAssertion",
  "organization",
  "member",
  "invitation",
] as const;

describe("Step 21 Workers Runtime Endpoints & Local D1 Schema", () => {
  it("initializes all 15 Better Auth D1 tables cleanly before /migrate or OAuth requests", async () => {
    const db = (env as unknown as { learn_mcp_step_21_auth: D1Database }).learn_mcp_step_21_auth;
    expect(db).toBeDefined();

    const rows = await db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all<{ name: string }>();
    const tableNames = new Set((rows.results ?? []).map((r) => r.name));

    for (const requiredTable of REQUIRED_BETTER_AUTH_TABLES) {
      expect(tableNames.has(requiredTable), `Missing D1 table: ${requiredTable}`).toBe(true);
    }

    // Also verify Better Auth's runtime /migrate sees zero pending creations or column additions
    const secret = (env as unknown as { BETTER_AUTH_SECRET?: string }).BETTER_AUTH_SECRET;
    expect(secret).toBeTruthy();

    const unauthMigrate = await SELF.fetch("https://example.com/migrate", { method: "POST" });
    expect(unauthMigrate.status).toBe(401);

    const migrateRes = await SELF.fetch("https://example.com/migrate", {
      method: "POST",
      headers: { "x-migration-secret": secret! },
    });
    expect(migrateRes.status).toBe(200);
    const migrateBody = (await migrateRes.json()) as {
      success?: boolean;
      created?: string[];
      added?: string[];
    };
    expect(migrateBody.success).toBe(true);
    expect(migrateBody.created).toEqual([]);
    expect(migrateBody.added).toEqual([]);
  });

  it("serves sign-in, OAuth PRM metadata, sign-up in local D1, and challenges unauthenticated /mcp calls", async () => {
    const signInRes = await SELF.fetch("https://example.com/sign-in");
    expect(signInRes.status).toBe(200);
    expect(await signInRes.text()).toContain("Stockroom Inventory");

    const prmRes = await SELF.fetch("https://example.com/.well-known/oauth-protected-resource");
    expect(prmRes.status).toBe(200);

    // Exercise Better Auth sign-up and sign-in against initialized local D1 tables (`user`, `organization`, `member`)
    const signUpRes = await SELF.fetch(
      "https://learn-mcp-step-21.syedarohaba.workers.dev/api/auth/sign-up/email",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://learn-mcp-step-21.syedarohaba.workers.dev",
        },
        body: JSON.stringify({
          email: "ci-runtime-check@stockroom.example",
          password: "StockroomRuntime!2026",
          name: "CI Runtime User",
        }),
      },
    );
    expect(signUpRes.status).toBe(200);

    const signInAttempt = await SELF.fetch(
      "https://learn-mcp-step-21.syedarohaba.workers.dev/api/auth/sign-in/email",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://learn-mcp-step-21.syedarohaba.workers.dev",
        },
        body: JSON.stringify({
          email: "ci-runtime-check@stockroom.example",
          password: "StockroomRuntime!2026",
        }),
      },
    );
    expect(signInAttempt.status).toBe(200);

    const db = (env as unknown as { learn_mcp_step_21_auth: D1Database }).learn_mcp_step_21_auth;
    const createdUser = await db
      .prepare(`SELECT u.id AS userId, m.organizationId AS orgId FROM user u INNER JOIN member m ON m.userId = u.id WHERE u.email = ?`)
      .bind("ci-runtime-check@stockroom.example")
      .first<{ userId: string; orgId: string }>();
    expect(createdUser?.userId).toBeTruthy();
    expect(createdUser?.orgId).toBeTruthy();

    const inviteRedirect = await SELF.fetch("https://example.com/accept-invite?id=test", {
      redirect: "manual",
    });
    expect(inviteRedirect.status).toBe(302);
    expect(inviteRedirect.headers.get("location")).toContain("/sign-in");

    const dashboardRedirect = await SELF.fetch("https://example.com/dashboard", {
      redirect: "manual",
    });
    expect(dashboardRedirect.status).toBe(302);
    expect(dashboardRedirect.headers.get("location")).toContain("/sign-in");

    const mcpRes = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpRes.status).toBe(401);
  });
});
