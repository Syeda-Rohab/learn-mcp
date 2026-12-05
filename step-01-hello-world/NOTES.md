https://learn-mcp-step-01.syeda-rohab.workers.dev/mcp
# Step 01 - Hello World MCP Server

## Project
- Server name: learn-mcp-step-01
- Platform: Cloudflare Workers
- MCP endpoint: https://learn-mcp-step-01.syeda-rohab.workers.dev/mcp

## Tools

### 1. greet
- Input: name (string)
- Returns a friendly greeting.
- Tested successfully using MCP Inspector.

### 2. get_time
- Input: Optional IANA timezone.
- Returns the current date and time.
- Tested successfully using Asia/Karachi timezone.

## Architecture
- Uses McpServer from @modelcontextprotocol/server.
- Uses createMcpHandler from agents/mcp/server.
- A fresh MCP server is created using createServer.

## Testing
- Tested greet and get_time using MCP Inspector.
- Tested 20 concurrent greet requests using Vitest.
- GitHub Actions test workflow passed successfully.

## Deployment
- Deployed successfully to Cloudflare Workers.
- Deployment URL:
  https://learn-mcp-step-01.syeda-rohab.workers.dev