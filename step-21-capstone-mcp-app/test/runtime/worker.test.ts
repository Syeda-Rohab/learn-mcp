import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Step 21 Workers Runtime Smoke Tests", () => {
  it("serves sign-in, OAuth PRM metadata, and challenges unauthenticated /mcp calls", async () => {
    expect(env).toBeDefined();

    const signInRes = await SELF.fetch("https://example.com/sign-in");
    expect(signInRes.status).toBe(200);
    expect(await signInRes.text()).toContain("Stockroom Inventory");

    const prmRes = await SELF.fetch("https://example.com/.well-known/oauth-protected-resource");
    expect(prmRes.status).toBe(200);

    const mcpRes = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcpRes.status).toBe(401);
  });
});
