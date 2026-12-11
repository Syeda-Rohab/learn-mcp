#!/usr/bin/env node
/**
 * Step 19 Intent-Driven Dashboard Evaluation Script (20 Prompts)
 * Maps realistic manager intents across the 5-widget composable library
 * (KpiCard, SalesChart, OrdersTable, OrderForm, TaskStatus) and server tools.
 * Runs in $0 zero-cost mode when ANTHROPIC_API_KEY is unset.
 */
import fs from "node:fs";
import path from "node:path";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const PROMPTS_PATH = path.join(STEP_DIR, "evals", "dashboard-prompts.json");
const MCP_URL =
  process.env.MCP_SERVER_URL ??
  process.env.MCP_URL ??
  "https://learn-mcp-step-19.syedarohaba.workers.dev/mcp";
const MODEL = process.env.EVAL_MODEL ?? "claude-sonnet-4-20250514";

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

async function main() {
  const prompts = JSON.parse(fs.readFileSync(PROMPTS_PATH, "utf8"));
  const readOnly = prompts.filter((p) => p.readOnly).length;
  const widgets = new Set(prompts.map((p) => p.expectedWidget).filter(Boolean));
  console.log(
    `[eval:dashboard] Loaded ${prompts.length} prompts (${readOnly} read-only, ${prompts.length - readOnly} write/stateful)`,
  );
  console.log(`[eval:dashboard] Widgets covered (${widgets.size}): ${[...widgets].join(", ")}`);

  const apiKey = loadDevVar("ANTHROPIC_API_KEY");
  const token = loadDevVar("MCP_BEARER_TOKEN");
  if (!apiKey) {
    console.log(
      "[eval:dashboard] ANTHROPIC_API_KEY is not set ($0 zero-cost mode enabled). " +
        "Use evals/dashboard-results.md with Claude Free & ChatGPT Free to record actual client passes.",
    );
    return;
  }

  if (!token) {
    throw new Error("MCP_BEARER_TOKEN required when ANTHROPIC_API_KEY is set.");
  }

  const toolsResp = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  const toolsJson = await toolsResp.json();
  const anthropicTools = (toolsJson.result?.tools ?? []).map((t) => ({
    name: t.name,
    description: t.description ?? t.name,
    input_schema: t.inputSchema ?? { type: "object", properties: {} },
  }));

  let passed = 0;
  for (const item of prompts) {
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
        messages: [{ role: "user", content: item.prompt }],
      }),
    });
    const data = await res.json();
    const useBlock = (data.content ?? []).find((b) => b.type === "tool_use");
    const got = useBlock?.name ?? null;
    const ok = got === item.expectedTool;
    if (ok) passed += 1;
    console.log(
      `[${item.id}] expected=${item.expectedTool} (${item.expectedWidget ?? "text"}) got=${got} -> ${ok ? "PASS" : "FAIL"}`,
    );
  }
  console.log(`[eval:dashboard] Score: ${passed}/${prompts.length}`);
}

main().catch((err) => {
  console.error("[eval:dashboard] Error:", err.message);
  process.exit(1);
});
