
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

async function callGreet(name: string) {
  const response = await SELF.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
      },
    }),
  });

  expect(response.ok).toBe(true);

  const result = await response.text();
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
