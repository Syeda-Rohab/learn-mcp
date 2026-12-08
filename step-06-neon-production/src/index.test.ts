import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("Step 02 MCP server", () => {
  it("recognizes the list_notes tool", async () => {
    const response = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: { Host: "localhost", "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "list_notes" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_notes", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientInfo": { name: "Step02 Test", version: "1.0.0" }, "io.modelcontextprotocol/clientCapabilities": {} } } })
    });
    const result = await response.text();
    expect(response.ok, result).toBe(true);
    expect(result).not.toContain("Tool list_notes not found");
  });
});
