import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function callGreet(name: string) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": {
            name: "Step01 Test",
            version: "1.0.0",
          },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });

  const result = await response.text();
  expect(response.ok, `HTTP ${response.status}: ${result}`).toBe(true);
  expect(result).toContain(`Hello, ${name}!`);
}

describe("MCP server", () => {
  it("handles 20 concurrent greet requests independently", async () => {
    const names = Array.from(
      { length: 20 },
      (_, index) => `Person-${index + 1}`,
    );

    await Promise.all(names.map((name) => callGreet(name)));
  });
});