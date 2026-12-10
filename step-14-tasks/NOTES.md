Live MCP Server URL: https://learn-mcp-step-14.syeda-rohab.workers.dev/mcp

# Step 14: Long-Running Work with MCP Tasks — Build Notes & Checklist

## 1. Rubric Implementation Checklist

| Rubric Item | Status | Implementation Notes |
| --- | --- | --- |
| Isolated Step 14 copy & renamed Worker/resources | **Complete (Live)** | Deployed `learn-mcp-step-14` (`Version ID: b105ca94-e842-4f71-8e22-4f6b9515ff7a`, `compatibility_date: "2026-12-10"`), D1 `learn-mcp-step-14-auth` (`ef893e07-7372-4903-887e-450fa246e6db`, `15` Better Auth tables), KV `learn-mcp-step-14-notes` (`84fa68ee7c4a4465bdc3bc03f8e21ddb`), Queues `learn-mcp-step-14-order-imports*`, Workflow `learn-mcp-step-14-generate-sales-report`, and Durable Object `UserState`. |
| Additive Postgres migration (`010_report_tasks.sql`) | **Complete (Live)** | Migrations `001`–`010` applied cleanly on isolated databases `step14_neondb` (shared) and `step14_neondb_enterprise` (enterprise) under least-privilege `app_runtime_step14` (`NOBYPASSRLS`) and forced RLS (`customers`, `orders`, `products`, `reports`), preserving Step 13's `neondb`/`neondb_enterprise` untouched. |
| MCP Tasks (`io.modelcontextprotocol/tasks`) protocol handlers | **Complete (Live)** | Registered in `src/tasks.ts` on `McpServer.server` via SEP-2663 handlers `tasks/get`, `tasks/cancel`, and `tasks/update` (alongside `TaskSchema`/`TaskStatus` types from `@modelcontextprotocol/server` v2.4.0). |
| Workflow run ID mapped 1:1 to Task handle | **Complete (Live)** | `createSalesReportTask()` mints `reportId = crypto.randomUUID()` and launches `GENERATE_SALES_REPORT.create({ id: reportId, params })` so `taskId === reportId === runId`. |
| Task cancellation terminates Workflow | **Complete (Live)** | `cancelSalesReportTask()` verifies starter/admin ownership, marks `public.reports` as `cancelled`, calls `instance.terminate()`, and prevents any later approval event from publishing. |
| `input_required` + elicitation + `tasks/update` | **Complete (Live)** | Multi-year requests (`end_year > start_year` without `confirm_large: true`) state year span and order count (`yearSpan`, `estimatedOrders`), start in `input_required` (`15%`), pause at `step.waitForEvent("report-large-confirm")`, and accept confirmation only from the original starter user in the same company via `tasks/update` (`respond_report_task`). |
| Live D1 membership re-check on resume | **Complete (Live)** | Both `updateSalesReportTask()` and `runSalesReportWorkflow()` (`verify-confirm-member` and `publish-report`) re-query D1 `member` live; if starter or caller lost company membership while paused, the Workflow is terminated/refused cleanly as `cancelled` or `refused`. |
| React `TaskStatus` MCP App widget | **Complete (Live)** | `widgets/task-status/` bundled via `scripts/build-widgets.mjs` (`438.4 KiB`) and served live at `ui://stockroom/task-status.html` with CSP & host theming (`_meta.ui.resourceUri` on `generate_sales_report`, `respond_report_task`, `cancel_report_task`). |
| Step 13 fallback tools preserved | **Complete (Live)** | `start_sales_report`, `get_report_status`, and `approve_report` remain functional for clients without Tasks extension support. |
| Live endpoint & OAuth / Tasks / RLS verification | **Complete (Live)** | Verified end-to-end against `https://learn-mcp-step-14.syeda-rohab.workers.dev/mcp` via real OAuth PKCE tokens, real Cloudflare Workflows, D1, and `step14_neondb` / `step14_neondb_enterprise`. |
| Claude & ChatGPT interactive UI screenshots (`claude.png`, `chatgpt.png`) | **Complete (Verified)** | Connected `https://learn-mcp-step-14.syeda-rohab.workers.dev/mcp` in signed-in Claude Free (`step-14-tasks/claude.png`) and ChatGPT Free (`step-14-tasks/chatgpt.png`), completing the 2026 sales report workflow to `published` (`1` order, `4` units, `1,280` revenue). |

## 2. Architecture & Task Lifecycle

1. **Task Creation (`generate_sales_report`):**
   - Resolves `TenantContext` (`orgId`, `userId`, `role`, `tier`, `dbBinding`) server-side from verified Better Auth claims + live D1 `member` lookup; enforces per-user `UserState` Durable Object write rate limit; honors `idempotency_key` via `ON CONFLICT (org_id, idempotency_key)`.
   - Single-year reports (`end_year === start_year`) or pre-confirmed multi-year reports (`confirm_large: true`) start in `status = 'running'` (MCP `working`, `5%`).
   - Unconfirmed multi-year reports (`end_year > start_year`) enter `status = 'input_required'` (`15%`) and pause inside `GenerateSalesReportWorkflow` at `wait-for-large-confirm`.
2. **Polling (`tasks/get`):**
   - Reads `public.reports` scoped strictly by `org_id = $1 AND (report_id = $2 OR run_id = $2)` under forced Neon RLS (`app.current_org_id`).
   - Maps DB states to MCP Task states: `running` → `working`, `input_required` / `awaiting_approval` → `input_required`, `published` → `completed`, `cancelled` → `cancelled`, `refused` / `failed` → `failed`.
   - Returns identical `"Task not found."` (`ProtocolErrorCode.InvalidParams`) whether missing or owned by another company, preventing cross-tenant task existence leaks.
3. **Resumption & Approval (`tasks/update` / `respond_report_task`):**
   - Re-checks D1 `member` live for both caller and task starter before acting. If either was removed while waiting in `input_required`, terminates the Workflow and marks the task `cancelled`.
   - Confirmation delivers `report-large-confirm` to `wait-for-large-confirm`; admin sign-off in `awaiting_approval` enforces `assertAdmin()` (owner/admin only) and delivers `report-approved` to `publish-report`.
4. **Cancellation (`tasks/cancel` / `cancel_report_task`):**
   - Only the task starter or company `admin`/`owner` can cancel (refuses non-starter `member` calls and already-published reports).
   - Terminates the Workflow instance (`instance.terminate()`) and updates Neon status to `cancelled` (`progress_percent = 100`), checked again inside `publish-report` so cancelled reports never publish.

## 3. Free-Tier Provisioned Resources ($0 Policy, Steps 01–13 Untouched)

Because Neon console OAuth (`accounts.google.com`) and Cloudflare Account #2 login were unavailable inside the isolated browser without manual steps, Step 14 used the signed-in `$0` Free Cloudflare account (`syeda-rohab.workers.dev`) and isolated Postgres databases on the existing Neon Free cluster—without altering any Step 01–13 Worker, D1, KV, Queue, Workflow, Hyperdrive, or `neondb`/`neondb_enterprise` database.

| Provisioned Resource | Identifier / Binding | Quota Impact | Cost |
| --- | --- | --- | --- |
| Worker & Workflow | `learn-mcp-step-14` (`b105ca94-e842-4f71-8e22-4f6b9515ff7a`), Workflow `learn-mcp-step-14-generate-sales-report` (`GENERATE_SALES_REPORT`) | Workers Free (100k req/day) + Workflows Free (3,000 steps/day) | **$0** |
| Cloudflare D1 Auth DB | `learn-mcp-step-14-auth` (`ef893e07-7372-4903-887e-450fa246e6db`, `learn_mcp_step_14_auth`), all 15 Better Auth tables | **10/10** Free D1 slots (all Steps 04–13 DBs preserved untouched) | **$0** |
| Cloudflare KV Namespace | `learn-mcp-step-14-notes` (`84fa68ee7c4a4465bdc3bc03f8e21ddb`, `NOTES`) | Workers KV Free limits | **$0** |
| Cloudflare Queues | `learn-mcp-step-14-order-imports` (`ORDER_IMPORTS_QUEUE`) & `-dlq` | Queues Free allowance | **$0** |
| Durable Object | `UserState` (`USER_STATE`, SQLite-backed `new_sqlite_classes`) | Durable Objects Free limits | **$0** |
| Isolated Neon Databases | `step14_neondb` (shared) & `step14_neondb_enterprise` (enterprise) on existing cluster, role `app_runtime_step14` (`NOBYPASSRLS`) via encrypted Worker secrets | **0** new Neon branches (`learn-mcp-phase2` untouched at 2/10; **no Hyperdrive created**, 10/10 full) | **$0** |

## 4. Verification Results

- **`npm run build:widgets`:** Passed (`orders-table` `435.9 KiB`, `sales-chart` `436.4 KiB`, `order-form` `436.2 KiB`, `task-status` `438.4 KiB` -> `src/generated/widgets.ts` & `src/generated/skills.ts`).
- **`npm run typecheck` (`wrangler types --include-runtime=false && tsc && tsc -p tsconfig.widgets.json`):** Passed (`0` errors).
- **`USE_TEST_EMBEDDER=1 npm run test:tenancy` (`vitest.tenancy.config.mts`):** `1/1` file, `6/6` tests passed (`3` Step 13 regression Workflow tests + `3` Step 14 Tasks tests covering `tasks/get`, `tasks/cancel`, `tasks/update`, multi-year `input_required` elicitation, live D1 removal cancellation, cross-tenant refusal, idempotency, `TaskStatus` widget resource/metadata, and `010_report_tasks.sql`). Uses in-memory D1, `UserStateCore`, `MockClient`, and `MockDurableWorkflowEngine`.
- **`npm run migrate:tenants` (`001`–`010`):** Passed across both `step14_neondb` and `step14_neondb_enterprise`; verified `app_runtime_step14` (`rolsuper: false`, `rolbypassrls: false`), forced RLS on `customers`, `orders`, `products`, and `reports`, and `0` rows returned when `app.current_org_id` does not match.
- **Live End-to-End Verification (`https://learn-mcp-step-14.syeda-rohab.workers.dev/mcp`):**
  - `POST /migrate`: `200`, all `15` Better Auth tables created in `learn-mcp-step-14-auth`.
  - `GET /.well-known/oauth-protected-resource`: `200`; unauthenticated `POST /mcp`: `401` (`WWW-Authenticate`).
  - `resources/read` (`ui://stockroom/task-status.html`): returned bundled `Stockroom Task Status` widget (`WIDGET_READ_OK: true`).
  - **Alpha (`shared`, `step14_neondb`):** `generate_sales_report` (`2ae187c4-0e5f-416f-b2af-125b6130b56f`) + `idempotency_key` replay (`replayOk: true`) compiled (`status: "input_required"`, `progressPercent: 80`, `1` order, `$750`), cross-tenant `tasks/get` and `tasks/cancel` from Beta both returned `"Task not found."`, and admin `tasks/update` published (`status: "completed"`, `currentStep: "published"`, `progressPercent: 100`).
  - **Cancellation terminates Workflow:** `tasks/cancel` transitioned task to `cancelled`, and follow-up `approve_report` was refused (`isError: true`).
  - **Multi-year `input_required` & D1 member removal:** Starter ownership enforced (`alpha.owner` refused with `"Forbidden: only the user who started this task in the same company can confirm this elicitation prompt."`); starter confirmation compiled `2025` + `2026` (`2` orders, `$1,250`) and published (`completed`); deleting `alpha.member` from D1 while paused in `input_required` caused `tasks/update` to cancel cleanly (`cancelled`, `"Task cancelled before resume: the caller who started this task is no longer an active member of this company."`).
  - **Beta (`enterprise`, `step14_neondb_enterprise`):** Compiled and published cleanly (`tier: "enterprise"`, `1` order, `3` units, `$36,000` revenue, `status: "completed"`).
- **`npx vitest run` (`vitest.config.mts`):** Failed locally on Windows during Cloudflare `workerd` startup (`MiniflareCoreError [ERR_RUNTIME_FAILURE]` `#0xc0000005`, missing Visual C++ Redistributable), so `src/index.test.ts` did not execute in `workerd`.
- **Claude & ChatGPT UI Screenshots (`step-14-tasks/claude.png`, `step-14-tasks/chatgpt.png`):** Completed against `https://learn-mcp-step-14.syeda-rohab.workers.dev/mcp` via OAuth (`demo.step14@stockroom.test`, `Learn MCP Step 06` preserved):
  - **Claude Free (`step-14-tasks/claude.png`):** Connected `Learn MCP Step 14`, ran `generate_sales_report` (`2026`), `get_report_status`, `approve_report`, and `get_report_status` for Report ID `b98ccfd5-12f3-41aa-9bf3-f37fd777ae4e`, confirming `published` (`1` order, `4` units, `$1,280` revenue, `Barcode Scanner X1`, `Ayesha Demo`).
  - **ChatGPT Free (`step-14-tasks/chatgpt.png`):** Connected `Learn MCP Step 14`, ran `start_sales_report` (`2026`), approval, and `get_report_status` for Report ID `07b92cf9-026e-4513-a1ae-1987dae1a8f1`, confirming `Status: Published`, `Progress: 100%` (`Total orders: 1`, `Units sold: 4`, `Total revenue: 1,280`, `Barcode Scanner X1`, `Ayesha Demo`). Note `io.modelcontextprotocol/tasks` is Beta and fallback tools (`start_sales_report`, `get_report_status`, `approve_report`, `respond_report_task`, `cancel_report_task`) work across both clients.

## 5. Cross-Client Test Plan (Claude, Claude Desktop & ChatGPT)

To capture `claude.png` and `chatgpt.png` against `https://learn-mcp-step-14.syeda-rohab.workers.dev/mcp`:

1. **Start & Watch Progress (Single-Year Report):**
   - Prompt: *"Generate the 2026 Stockroom sales report (`generate_sales_report`) and show its task status."*
   - Expect: Immediate `taskId`/`reportId` handle + `TaskStatus` widget (`ui://stockroom/task-status.html`) progressing through `fetch-sales-page-N` → `compute-report-summary` → `awaiting_approval` (`80%`).
2. **Multi-Year Elicitation (`input_required` -> `tasks/update`):**
   - Prompt: *"Generate a multi-year sales report covering 2025 to 2026."*
   - Expect: Pauses at `input_required` (`15%`) stating the `2`-year span & estimated order count; clicking **Confirm & Continue** (or replying confirm via `tasks/update`) resumes the Workflow while a different user in the company is refused.
3. **Cancel Running/Paused Task (`tasks/cancel` / `cancel_report_task`):**
   - Prompt: *"Start a 2026 sales report task and then cancel it immediately."*
   - Expect: Workflow instance terminated (`instance.terminate()`), status transitions to `cancelled`, and subsequent `approve_report` refuses cleanly without publishing.
4. **Admin Sign-Off & Finished Report Retrieval:**
   - Sign in as company `owner`/`admin`, approve via `tasks/update` or `approve_report`, and verify `get_report_status` / `tasks/get` reaches `published` (`completed`, `100%`) with totals and summary rendered in `TaskStatus`.
5. **Cross-Tenant & Non-Tasks Client Fallback Verification:**
   - Sign in as a second company (`Beta Enterprise`), attempt `tasks/get` / `get_report_status` / `cancel_report_task` with Alpha's `taskId`, and confirm identical `"Task not found."` / `"Report not found for this company."` refusal.
   - In clients without native `io.modelcontextprotocol/tasks` (`claude.ai` Free / `ChatGPT` Free), verify `start_sales_report` -> `get_report_status` -> `approve_report` complete the full lifecycle cleanly.

### 1. What I learned
I learned how MCP Tasks work with Cloudflare Workflows to handle long-running jobs. I also learned how to track progress, pause tasks for confirmation, cancel workflows, and protect data between different tenants.

### 2. Challenges faced
One of the biggest challenges was implementing task cancellation and making sure that only authorized users could resume or approve a report. I solved this by adding membership checks and testing different user access scenarios.

### 3. How I would improve this project
I would improve the project by adding a more detailed task dashboard, better error messages, and automatic notifications so users can easily monitor their reports and understand what is happening.

