import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";

describe("Step 18 Workers Runtime Endpoints & Auth Integration", () => {
  beforeAll(async () => {
    const migrationSecret = (
      env as unknown as { BETTER_AUTH_SECRET?: string }
    ).BETTER_AUTH_SECRET;
    expect(migrationSecret).toBeTruthy();

    const migrateRes = await SELF.fetch("http://localhost/migrate", {
      method: "POST",
      headers: { "x-migration-secret": migrationSecret! },
    });
    expect(migrateRes.status).toBe(200);
    const migrateBody = (await migrateRes.json()) as { success?: boolean };
    expect(migrateBody.success).toBe(true);
  });

  it("rejects unauthorized /migrate, unauthenticated POST /mcp requests with 401, and serves OAuth metadata", async () => {
    const unauthMigrate = await SELF.fetch("http://localhost/migrate", {
      method: "POST",
    });
    expect(unauthMigrate.status).toBe(401);

    const prm = await SELF.fetch("http://localhost/.well-known/oauth-protected-resource");
    expect(prm.status).toBe(200);
    const prmJson = (await prm.json()) as {
      resource?: string;
      authorization_servers?: string[];
    };
    expect(prmJson.resource).toContain("/mcp");
    expect(Array.isArray(prmJson.authorization_servers)).toBe(true);

    const mcp = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });
    expect(mcp.status).toBe(401);

    const callUnauth = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_orders", arguments: {} },
      }),
    });
    expect(callUnauth.status).toBe(401);
  });

  it("serves /sign-in and redirects /accept-invite and /dashboard behind sign-in", async () => {
    const signIn = await SELF.fetch("http://localhost/sign-in");
    expect(signIn.status).toBe(200);

    const invite = await SELF.fetch("http://localhost/accept-invite?id=test", {
      redirect: "manual",
    });
    expect(invite.status).toBe(302);
    expect(invite.headers.get("location")).toContain("/sign-in");

    const dashboard = await SELF.fetch("http://localhost/dashboard", {
      redirect: "manual",
    });
    expect(dashboard.status).toBe(302);
    expect(dashboard.headers.get("location")).toContain("/sign-in");
  });
});
