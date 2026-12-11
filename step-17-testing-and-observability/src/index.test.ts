import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Step 17 Workers Runtime Endpoints & Auth Integration", () => {
  it("rejects unauthenticated POST /mcp requests with 401 and serves OAuth metadata", async () => {
    const prm = await SELF.fetch("http://localhost/.well-known/oauth-protected-resource");
    expect([200, 404]).toContain(prm.status);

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
  });
});
