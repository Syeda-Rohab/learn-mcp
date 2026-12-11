Live MCP Server URL: https://learn-mcp-step-17.syedarohaba.workers.dev/mcp

# Step 17: Testing, Evals and Observability — Build Notes & Checklist

## 1. Deliverables & Status Summary

| Deliverable / Requirement | Status | Verification & Notes |
| --- | --- | --- |
| Isolated `step-17-testing-and-observability/` copy | **Complete (Live)** | Copied from Step 16 (`AGENTS.md` "Copying a step"), renamed Worker/D1/KV/Queues/Workflow to `learn-mcp-step-17`, `compatibility_date: "2026-12-11"`, deployed to Account #2. |
| Unit, Integration & Security Tests (`vitest`) | **Complete (Node Suite Pass)** | `USE_TEST_EMBEDDER=1 npm run test:tenancy` passes **`5/5` test files (`23/23` tests)**: `test/unit/observability.test.ts` (`3/3`), `test/integration/mcp-integration.test.ts` (`1/1`), `test/events/events.test.ts` (`4/4`), `test/tenancy/cross-tenant.test.ts` (`6/6`), `test/security/security.test.ts` (`9/9`). |
| Workers Runtime Tests (`@cloudflare/vitest-plugin`) | **Configured for Linux CI; Windows Blocked Locally** | Added `test/runtime/worker.test.ts` (`vitest.config.mts`) and `.github/workflows/step-17-tests.yml` (`ubuntu-latest`). Locally on Windows, `workerd` crashes at startup (`MiniflareCoreError [ERR_RUNTIME_FAILURE]` `#0xc0000005`, missing/outdated Microsoft Visual C++ Redistributable), so Linux `workerd` tests await push to GitHub Actions. |
| Eval Set (`evals/`) & Two-Part Runner (`npm run evals`) | **Complete (30/30 Evaluated)** | Built 30 realistic prompts in `evals/prompts.json` (`19` read-only, `11` write/stateful) + `scripts/evals.mjs`. Automated Claude API run was skipped (`ANTHROPIC_API_KEY` unset for `$0` policy per `docs/quratulain-zero-cost-ai-workflow.md`), replaced by full 30-prompt manual passes in **Claude Free** (`30/30` tool selection match) and **ChatGPT Free** (`29/30` match, `P10` overlap noted) recorded in `evals/results.md`. |
| Structured Logs, Traces & Spans (`OBSERVABILITY.md`) | **Complete (Live `wrangler tail` Verified)** | Enabled `observability` (`logs` + `traces` at `100%` sampling) in `wrangler.jsonc`; implemented `withSpan()` and `emitToolTelemetry()` (`src/observability.ts`) across `/mcp` ingress, `db.tenant.tx`, and Queue batches. Observed real live spans via `wrangler tail --format json` (recorded in `OBSERVABILITY.md`). Note: Cloudflare Dashboard web tab returned HTTP 403 for the current browser session. |
| Architecture Boundaries (`ARCHITECTURE.md` + `scripts/check-architecture.sh`) | **Complete (Verified)** | Enforces 6 rules (`npm run check:arch`), documents static-analysis limits, passed with `0` violations, and caught a deliberate `import { Client } from 'pg'` test in `src/sales.ts` (`exit 1`) before revert. |
| GitHub Actions CI Workflow | **Ready for Push (Not Yet Triggered)** | `.github/workflows/step-17-tests.yml` runs `npm ci`, `check-architecture.sh`, `npm run typecheck`, `test:tenancy`, `npx vitest run --no-file-parallelism` (Linux `workerd`), `npm run evals`, and `wrangler deploy --dry-run`. Awaiting user commit/push to run on GitHub. |
| Client Screenshots (`claude.png`, `chatgpt.png`) | **Complete (Verified)** | Saved [claude.png](claude.png) and [chatgpt.png](chatgpt.png) showing connected live evaluations against `learn-mcp-step-17`, real tool executions, widgets (`OrdersTable`, `SalesChart`, `OrderForm`), and sidebars collapsed. |

---

## 2. Architecture Boundary Enforcement & Deliberate Violation Proof

`ARCHITECTURE.md` and `scripts/check-architecture.sh` enforce six boundaries across `src/` and `widgets/`, routing Postgres `TenantDbClient` typing through `src/tenantRouter.ts` so no other `src/` module imports `"pg"`.

Deliberate violation proof (temporarily adding `import { Client } from 'pg';` at line 1 of `src/sales.ts`, running `bash scripts/check-architecture.sh`, then restoring `src/sales.ts`):

```text
Checking architecture boundaries in /c/Users/Dell/Desktop/learn-mcp/step-17-testing-and-observability ...
ARCHITECTURE VIOLATION [Rule-1-Single-DB-Driver] at src/sales.ts:1 -> Forbidden import of 'pg' outside src/tenantRouter.ts: import { Client } from 'pg';
FAILED: 1 architecture boundary violation(s) detected.
EXIT_ON_VIOLATION=1
```

After reverting `src/sales.ts`:
```text
Checking architecture boundaries in /c/Users/Dell/Desktop/learn-mcp/step-17-testing-and-observability ...
PASS: All 6 architecture boundary checks passed with 0 violations.
```

---

## 3. Provisioned Free-Tier Resources (`$0` Cost, Account #2)

| Resource | Identifier / Binding | Cost |
| --- | --- | --- |
| Cloudflare Account #2 | `syedarohaba@gmail.com` (`575683a94153bcc42c7c5b28455ad430`, `0` paid subscriptions) | **$0** |
| Worker & Workflow | `learn-mcp-step-17`, `learn-mcp-step-17-generate-sales-report` | **$0** |
| D1 Auth Database | `learn-mcp-step-17-auth` (`91c5daa3-b8c6-4d31-96da-bda62274f1d2`, 15 Better Auth tables) | **$0** |
| KV Namespace | `learn-mcp-step-17-notes` (`NOTES`, `1e34f274dfa543669f933f8098431f00`) | **$0** |
| Queues & DLQs | `learn-mcp-step-17-order-imports` (+ `-dlq`), `learn-mcp-step-17-events` (+ `-dlq`) | **$0** |
| Durable Object | `UserState` (`USER_STATE`) | **$0** |
| Isolated Neon DBs | `step17_neondb` & `step17_neondb_enterprise`, runtime role `app_runtime_step17` (`rolsuper: false, rolbypassrls: false`, `13/13` forced RLS tables) | **$0** |
| Cloudflare Observability | Workers Logs & Traces enabled (`100%` head sampling on Free plan) | **$0** |

---

## 4. Verification Results & Live Client Outcomes

- **`bash scripts/check-architecture.sh`:** Passed (`0` violations across all 6 rules).
- **`npm run typecheck`:** Passed (`0` errors).
- **`USE_TEST_EMBEDDER=1 npm run test:tenancy`:** **Passed `5/5` files, `23/23` tests** (`unit/observability` `3/3`, `integration/mcp-integration` `1/1`, `events` `4/4`, `tenancy/cross-tenant` `6/6`, `security` `9/9`).
- **`npm run evals`:** Passed cleanly in `$0` zero-cost mode (`30` prompts verified loaded: `19` read-only, `11` write/stateful).
- **`npx vitest run --no-file-parallelism` (`vitest.config.mts`):** Fails locally on Windows (`#0xc0000005` `workerd` startup crash); CI runs the Linux `workerd` suite (`test/runtime/**/*.test.ts`) in `.github/workflows/step-17-tests.yml`. After CI run `48706029038` (`f2e03f9`) surfaced two Linux `workerd` issues (running Node-filesystem `test/tenancy/**/*.test.ts` inside `workerd`, and unmigrated Miniflare D1 tables for Better Auth), `vitest.config.mts` was scoped to `test/runtime/**/*.test.ts` (while `test:tenancy` runs `test/tenancy/**/*.test.ts` in Node) and `test/runtime/worker.test.ts` now runs `POST /migrate` in `beforeAll` before testing `/migrate`, `/.well-known/oauth-protected-resource`, `POST /mcp`, `/sign-in`, `/accept-invite`, and `/dashboard`.
- **Live Server Verification (`https://learn-mcp-step-17.syedarohaba.workers.dev`):**
  - `POST /migrate`: `200` (15 Better Auth tables); `GET /.well-known/oauth-protected-resource`: `200`; unauthenticated `/mcp`: `401`.
  - Live `tools/list` (`36` tools), `create_note` (`f640e7b4-3d7b-4e25-a2a1-bf26e12790d0`), `upload_sales_policy`/`add_policy_document`, `create_order` (PKR 1,700), `list_orders`, `get_sales_summary`, `open_order_form`, `describe_schema`, `search_sales_policy`, `find_products`, `list_notes`, `view_draft`, `list_recent_events`, `get_company_settings`, and Beta cross-tenant `list_orders` (`0` rows).
  - Live `wrangler tail --format json` observed `mcp_span` (`db.tenant.tx` `2143–2252 ms`, `mcp.http.request`), and `mcp_tool_call` telemetry.
- **ChatGPT Free & Claude Free 30-Prompt Evaluations (`evals/results.md`):**
  - **ChatGPT Free (`chatgpt.png`):** Evaluated `30/30` prompts (`19` live read-only executions + `11` non-mutating write selections), matching `29/30` expected tools (`P10` picked `get_sales_summary(overall)` instead of `answer_business_question`). Rendered `OrdersTable`, `SalesChart`, and `OrderForm`.
  - **Claude Free (`claude.png`):** Evaluated `30/30` prompts (`19` live read-only executions + `11` non-mutating write selections), matching `30/30` expected tools (`P16`/`P17` abstained below `0.55` threshold / unbackfilled product vectors). Rendered `OrdersTable`, `SalesChart`, and `OrderForm`.
  - Testing surfaced `P18`'s real registered tool name (`add_policy_document`), so `src/security.ts` (`TOOL_SCOPE_MAP`) and `evals/prompts.json` were updated to enforce `mcp:admin` scope on `add_policy_document`.

---

### Learner Reflection

- **What I learned:** I learned how to pair code-level unit, integration, and architecture boundary tests (`scripts/check-architecture.sh`) with a 30-prompt model evaluation across both Claude and ChatGPT and live edge telemetry (`wrangler tail` JSON spans), which immediately exposed both a tool-overlap edge case (`P10`) and a missing scope entry for `add_policy_document` (`P18`).
- **Challenges faced:** Live `wrangler tail` showed `mcp_tool_call` reporting `durationMs: 0` while `db.tenant.tx` reported `2252 ms` because `handler.fetch(...)` returns an SSE stream response immediately before async Neon queries complete inside the stream; checking `db.tenant.tx` spans alongside automatic Cloudflare traces gave accurate query latency visibility.
- **What I will learn next:** Next, I will push Step 17 and `.github/workflows/step-17-tests.yml` to trigger the Linux `workerd` CI run, then advance to Step 18 to polish production cross-client deployment testing.
