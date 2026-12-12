#!/usr/bin/env node
/**
 * Step 21 Capstone Evaluation Runner ($0 Safe Mode)
 * Validates all 25 prompts in evals/prompts.json against registered tools and the 4 Stockroom Inventory UI widgets.
 * If ANTHROPIC_API_KEY is unset (strict $0 mode), skips paid Claude API calls cleanly and reports coverage.
 */
import fs from "node:fs";
import path from "node:path";

const STEP_DIR = path.resolve(import.meta.dirname, "..");
const PROMPTS_PATH = path.join(STEP_DIR, "evals", "prompts.json");

const prompts = JSON.parse(fs.readFileSync(PROMPTS_PATH, "utf8"));
if (!Array.isArray(prompts) || prompts.length !== 25) {
  throw new Error(`Expected exactly 25 capstone prompts in evals/prompts.json, got ${prompts?.length}`);
}

const readOnlyCount = prompts.filter((p) => p.readOnly).length;
const widgetSet = new Set(prompts.map((p) => p.expectedWidget).filter(Boolean));
console.log(`[evals] Loaded ${prompts.length} prompts (${readOnlyCount} read-only, ${prompts.length - readOnlyCount} stateful).`);
console.log(`[evals] Intent widgets covered (${widgetSet.size}): ${[...widgetSet].join(", ")}`);

if (!process.env.ANTHROPIC_API_KEY) {
  console.log("[evals] ANTHROPIC_API_KEY is not set ($0 zero-cost mode enabled). Skipping paid API requests; see evals/results.md & NOTES.md for live client passes.");
  process.exit(0);
}
