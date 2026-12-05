import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";


function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      description: "Give a friendly greeting to a person.",
      inputSchema: {
        name: z.string().min(1).describe("Name of the person"),
      },
    },
    async ({ name }) => ({
      content: [
        {
          type: "text",
          text: `Hello, ${name}! Welcome to our MCP server.`,
        },
      ],
    }),
  );

  server.registerTool(
    "get_time",
    {
      description: "Get the current date and time in an optional timezone.",
      inputSchema: {
        timezone: z.string().optional().describe("IANA timezone, e.g. Asia/Karachi"),
      },
    },
    async ({ timezone }) => {
      try {
        const formatted = new Intl.DateTimeFormat("en-PK", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: timezone || "UTC",
        }).format(new Date());

        return {
          content: [{ type: "text", text: formatted }],
        };
      } catch {
        return {
          content: [{ type: "text", text: `Invalid timezone: ${timezone}` }],
          isError: true,
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  fetch(
    request: Parameters<typeof handler>[0],
    env: Parameters<typeof handler>[1],
    ctx: Parameters<typeof handler>[2],
  ) {
    return handler(request, env, ctx);
  },
};