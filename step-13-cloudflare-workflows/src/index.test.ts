import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Step 13 Cloudflare Workflows MCP server endpoints", () => {
  it("rejects unauthenticated POST /mcp requests", async () => {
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
        method: "skills/list",
      }),
    });
    expect(mcp.status).toBe(401);
  });

  it("serves /sign-in and protects /accept-invite behind sign-in", async () => {
    const signIn = await SELF.fetch("http://localhost/sign-in");
    expect(signIn.status).toBe(200);

    const invite = await SELF.fetch("http://localhost/accept-invite?id=test", {
      redirect: "manual",
    });
    expect(invite.status).toBe(302);
    expect(invite.headers.get("location")).toContain("/sign-in");
  });
});
