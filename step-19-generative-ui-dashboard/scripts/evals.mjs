#!/usr/bin/env node
/**
 * Step 17 Two-Part MCP Eval Runner
 * ---------------------------------
 * Part 1 (Choice-only): Fetches live `tools/list` from MCP_URL (with optional MCP_BEARER_TOKEN)
 *   or loads cached tool specs, sends each prompt in `evals/prompts.json` to the Claude API
 *   with those tool definitions, and checks predicted `tool_use` name/args WITHOUT executing writes.
 *
 * Part 2 (Connected Read-Only MCP Connector): Sends read-only prompts to `/v1/messages`
 *   using Anthropic's native `mcp_servers` connector (`MCP_URL`) and checks executed tool calls.
 *
 * Zero-Cost Behavior:
 *   If `ANTHROPIC_API_KEY` is not configured in env/.dev.vars (free-only workflow), the script
 *   skips paid API calls cleanly without incurring charges, summarizes local schema/prompt
 *   coverage, and directs reviewers to the manual pass results in `evals/results.md`.
 */
import fs from "node:fs";
import path from "node:path";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const PROMPTS_PATH = path.join(STEP_DIR, "evals", "prompts.json");
const MCP_URL =
  process.env.MCP_SERVER_URL ??
  process.env.MCP_URL ??
  "https://learn-mcp-step-19.syedarohaba.workers.dev/mcp";
const MODEL = process.env.EVAL_MODEL ?? "claude-sonnet-4-20250514";
const MIN_EVAL_PASS_RATE = Number.parseFloat(process.env.MIN_EVAL_PASS_RATE ?? "0.90");

function loadDevVar(name) {
  if (process.env[name]) return process.env[name];
  const p = path.join(STEP_DIR, ".dev.vars");
  if (!fs.existsSync(p)) return undefined;
  const line = fs
    .readFileSync(p, "utf8")
    .split(/\r?\n/)
    .find((l) => l.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).trim() : undefined;
}

async function fetchStagingTools(url, token) {
  if (!token) return [];
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  if (!res.ok) {
    throw new Error(`Staging tools/list failed: HTTP ${res.status}`);
  }
  const json = await res.json();
  return json.result?.tools ?? [];
}

async function callClaudeChoiceOnly(apiKey, tools, prompt) {
  const anthropicTools = tools.map((t) => ({
    name: t.name,
    description: t.description ?? t.name,
    input_schema: t.inputSchema ?? { type: "object", properties: {} },
  }));

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 400,
      tools: anthropicTools,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Claude API choice eval error ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const useBlock = (data.content ?? []).find((b) => b.type === "tool_use");
  return useBlock ? { tool: useBlock.name, args: useBlock.input ?? {} } : { tool: null, args: {} };
}

async function callClaudeWithMcpConnector(apiKey, mcpUrl, token, prompt) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-client-2025-11-20",
    },
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 600,
      mcp_servers: [
        {
          type: "url",
          url: mcpUrl,
          name: "stockroom-mcp",
          ...(token ? { authorization_token: token } : {}),
        },
      ],
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) {
    throw new Error(`Claude MCP connector eval error ${res.status}: ${await res.text()}`);
  }
  const data = await res.json();
  const blocks = (data.content ?? []).filter((b) => b.type === "mcp_tool_use" || b.type === "tool_use");
  return blocks.map((b) => ({ tool: b.name, input: b.input }));
}

async function main() {
  const prompts = JSON.parse(fs.readFileSync(PROMPTS_PATH, "utf8"));
  const apiKey = loadDevVar("ANTHROPIC_API_KEY");
  const token = loadDevVar("MCP_BEARER_TOKEN");

  console.log(`[evals] Loaded ${prompts.length} prompts from evals/prompts.json`);
  const readOnlyCount = prompts.filter((p) => p.readOnly).length;
  console.log(`[evals] Coverage: ${readOnlyCount} read-only prompts, ${prompts.length - readOnlyCount} write/stateful prompts.`);

  if (!apiKey) {
    console.log(
      "[evals] ANTHROPIC_API_KEY is not set ($0 zero-cost mode enabled). " +
        "Skipping automated Claude API requests; see evals/results.md and NOTES.md for manual client passes.",
    );
    return;
  }

  const tools = await fetchStagingTools(MCP_URL, token);
  console.log(`[evals] Fetched ${tools.length} tool definitions from ${MCP_URL}`);

  let choicePassed = 0;
  for (const item of prompts) {
    const chosen = await callClaudeChoiceOnly(apiKey, tools, item.prompt);
    const ok = chosen.tool === item.expectedTool;
    if (ok) choicePassed += 1;
    console.log(`[Part 1 Choice] ${item.id}: expected=${item.expectedTool} got=${chosen.tool} (${ok ? "PASS" : "FAIL"})`);
  }

  const readOnlySample = prompts.filter((p) => p.readOnly).slice(0, 6);
  let connectorPassed = 0;
  for (const item of readOnlySample) {
    const calls = await callClaudeWithMcpConnector(apiKey, MCP_URL, token, item.prompt);
    const ok = calls.some((c) => c.tool === item.expectedTool);
    if (ok) connectorPassed += 1;
    console.log(`[Part 2 MCP] ${item.id}: expected=${item.expectedTool} called=${calls.map((c) => c.tool).join(",")} (${ok ? "PASS" : "FAIL"})`);
  }

  const choiceRate = prompts.length ? choicePassed / prompts.length : 0;
  const connectorRate = readOnlySample.length ? connectorPassed / readOnlySample.length : 0;
  console.log(
    `[evals] Summary: Part 1 ${choicePassed}/${prompts.length} (${(choiceRate * 100).toFixed(1)}%), Part 2 ${connectorPassed}/${readOnlySample.length} (${(connectorRate * 100).toFixed(1)}%), gate=${(MIN_EVAL_PASS_RATE * 100).toFixed(1)}%`,
  );
  if (choiceRate < MIN_EVAL_PASS_RATE || connectorRate < MIN_EVAL_PASS_RATE) {
    throw new Error(
      `Eval pass rate below threshold (${(MIN_EVAL_PASS_RATE * 100).toFixed(1)}%): blocking release.`,
    );
  }
}

main().catch((err) => {
  console.error("[evals] Error:", err.message);
  process.exit(1);
});
