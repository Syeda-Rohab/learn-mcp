Live MCP Server URL: https://learn-mcp-step-13.syeda-rohab.workers.dev/mcp

# Step 13: Durable Jobs with Cloudflare Workflows — Build Notes & Verification

## 1. Architecture & Provisioned Free-Tier Resources
- **Worker:** `learn-mcp-step-13` (`https://learn-mcp-step-13.syeda-rohab.workers.dev`, Version ID `d819e886-0096-4377-bd43-6aecdad0225a`, `compatibility_date: "2026-12-10"`).
- **Cloudflare Workflows (`wrangler.jsonc`):**
  - Workflow Name: `learn-mcp-step-13-generate-sales-report`
  - Binding: `GENERATE_SALES_REPORT` -> Class: `GenerateSalesReportWorkflow` (`export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<Env, SalesReportWorkflowParams>` in `src/reports.ts`, re-exported from `src/index.ts`).
  - Free-tier limits verified: `3,000` steps/day, up to `1,024` steps/instance, `100` concurrent instances, `10 ms` CPU time/step (`step.sleep` and `step.waitForEvent` consume zero CPU while paused), `3`-day default retention.
- **Isolated Free-Tier Resources (`$0` billing, Steps 01–12 untouched):**
  - **Neon Branch (`learn-mcp-phase2`, project `super-fog-27941968`):** `step-13` (`br-hidden-hall-bic3fogr`, parent `production`, `Expires: Never` / Auto-delete disabled, slot `2/10` Free branches; `neondb` and `neondb_enterprise`, pooler `ep-withered-term-bij0wu3h-pooler.c-5.ap-southeast-1.aws.neon.tech`).
  - **Hyperdrive `10/10` Free Cap Workaround:** Reused `src/tenantRouter.ts`'s optional Hyperdrive fallback using encrypted Worker secrets (`SHARED_DATABASE_URL`, `ENTERPRISE_DATABASE_URL`) pointing least-privilege `app_runtime` (`NOBYPASSRLS`) to `step-13`'s `neondb` and `neondb_enterprise`.
  - **D1 Auth DB (`learn_mcp_step_13_auth`):** `learn-mcp-step-13-auth` (`b9dfa63d-2c66-40e0-92c8-622aa043c4e6`, slot `9/10` Workers Free, all 15 Better Auth tables migrated).
  - **KV Namespace (`NOTES`):** `learn-mcp-step-13-notes` (`da19375e98484df7a03c38062164def0`).
  - **Queues (`ORDER_IMPORTS_QUEUE`):** `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` (isolated from Step 12).
  - **Durable Object (`USER_STATE`):** SQLite-backed `UserState` (`new_sqlite_classes`).

## 2. Durable Workflow & MCP Tools (`src/reports.ts`, `db/migrations/009_sales_reports.sql`)
- **Neon Schema (`009_sales_reports.sql`):** Applied across both `shared` (`neondb`) and `enterprise` (`neondb_enterprise`); creates `public.reports` with `app_runtime` grants, `TRUNCATE` revoked, and forced RLS (`relrowsecurity = true`, `relforcerowsecurity = true` verified on both databases).
- **`GenerateSalesReportWorkflow` / `runSalesReportWorkflow()`:**
  1. `fetch-sales-page-N` (`step.do` with exponential retries): keyset-pages Neon orders (`SALES_PAGE_SIZE = 50`) for the calendar year under `withTenantDb()`.
  2. `compute-report-summary` (`step.do`): deterministic rollup (`totalOrders`, `totalUnits`, `totalRevenue`, `byMonth`, top 20 `byProduct`, top 20 `byCustomer`).
  3. `save-draft-report` (`step.do` with retries): idempotent `INSERT ... ON CONFLICT (org_id, report_id) DO UPDATE` storing compact `summary_json` and `status = 'awaiting_approval'`.
  4. `settle-before-approval` (`step.sleep`) + `wait-for-approval` (`step.waitForEvent("report-approved", timeout: "7 days")`): pauses with zero CPU until `approve_report` sends the approval event.
  5. `publish-report` (`step.do`): re-checks **live in D1 `member`** right before publishing that the approver still holds `admin`/`owner` and the run starter is still an active `member` of `orgId`; refuses cleanly (`status = 'refused'`, `published_at = NULL`) if either lost authority, otherwise sets `status = 'published'` idempotently.
- **MCP Tools:** `start_sales_report` (rate-limited, returns `reportId`/`runId` immediately), `get_report_status` (read-only, enforces `org_id = $1`, returns concise summary), and `approve_report` (rate-limited, admin-only, enforces company ownership in Neon, sends `report-approved` event).

## 3. Automated & Live Verification Results
- **`npm run typecheck` (`wrangler types && tsc && tsc -p tsconfig.widgets.json`):** Passed (`0` errors).
- **`npm run build:widgets`:** Passed (`orders-table` `435.9 KiB`, `sales-chart` `436.4 KiB`, `order-form` `436.2 KiB`).
- **`npm run test:tenancy` (`vitest.tenancy.config.mts`):** `1/1` file, `3/3` tests passed (55-order 2-page pagination, retry idempotency, `waitForEvent` pause/publish, cross-tenant refusal, non-admin `403`, durable step replay after simulated Worker redeploy, mid-run approver demotion refusing publish cleanly, schema & migration 009 RLS checks).
- **`npx vitest run` (`vitest.config.mts`):** Fails locally on Windows during `workerd` startup (`ERR_RUNTIME_FAILURE` `#0xc0000005` missing Microsoft Visual C++ Redistributable), so `src/index.test.ts` did not execute locally.
- **Live `/mcp` + OAuth + Cloudflare Workflow Verification (`https://learn-mcp-step-13.syeda-rohab.workers.dev`):**
  - Unauthenticated `POST /mcp` -> `401` (`WWW-Authenticate`), `/.well-known/oauth-protected-resource` -> `200`.
  - **Alpha (`shared` tier, `5f8yLoAE73v0SUAwZrRkztCZiymnRh7q`):** `start_sales_report` (`7b64490e-a88f-432e-bba8-966729df885b`) transitioned `running` -> `awaiting_approval` (`totalOrders: 1`, `totalUnits: 3`, `totalRevenue: 750`, `Alpha Notebook`, `Ayesha Alpha`) -> cross-tenant `get_report_status` and `approve_report` from Beta rejected (`betaGetAlphaBlocked: true`, `betaApproveAlphaBlocked: true`) -> `approve_report` resumed Workflow -> `status: "published"` (`workflowEngineState: "complete"`, `publishedAt: "2026-12-10T16:33:45.598Z"`), and duplicate `approve_report` safely rejected (`secondApproveRejectedSafely: true`).
  - **Beta (`enterprise` tier, `tUyLF9IyEfv5YtbXsciG4eurxMKtXPq5`):** `start_sales_report` (`662eb2f1-1f10-47df-98f1-43448076e416`) ran cleanly against `neondb_enterprise`, paused at `awaiting_approval`, approved cleanly, and completed (`status: "published"`, `totalRevenue: 36000`, `Cold Sensor Pro`).

## 4. Client Testing & Screenshots
- **ChatGPT Free (`chatgpt.png`, `chatgpt-awaiting.png`):** Connected `https://learn-mcp-step-13.syeda-rohab.workers.dev/mcp` as `beta.owner@stockroom.test` (`enterprise` tier on `neondb_enterprise`). Executed `start_sales_report` (`0a6a4763-9d91-484e-be64-c146e445b774`), checked `get_report_status` at `awaiting_approval` (`Cold Sensor Pro`, `Bilal Beta Enterprise`, `1` order, `3` units, `36,000` revenue), sent approval via `approve_report`, and verified `get_report_status` reached `status: "published"` (`workflowEngineState: "complete"`, `publishedAt: "2026-12-10T16:58:06.842Z"`). Temporary `Learn MCP Step 13` connector deleted afterward (`Learn MCP Step 06` preserved intact).
- **Claude Free (`claude.png`, `claude-quota.png` — Quota Blocker):** Connected and OAuth-authorized `https://learn-mcp-step-13.syeda-rohab.workers.dev/mcp` as `alpha.owner@stockroom.test`, verified all `29` MCP tools including `start_sales_report`, `get_report_status`, and `approve_report` (`claude.png`), and attempted to run Prompt 1 (`start_sales_report`), which was blocked by Claude Free's message quota (`"You are out of free messages until 11:50 PM"`, `HTTP 429`, `claude-quota.png`). Temporary `Learn MCP Step 13` connector removed cleanly afterward (`0` connectors remaining). Once quota resets after `11:50 PM`, optionally run one Claude chat test (`start_sales_report` -> `get_report_status` -> `approve_report`) and replace `claude.png` if desired.

### Learner Reflection

**1. What I learned:**  
I learned how Cloudflare Workflows can manage durable, long-running jobs. The workflow can process sales data in pages, save report drafts idempotently, pause for admin approval, and resume safely.

**2. Challenges:**  
The main challenges were configuring isolated Neon databases, implementing reliable workflow retries, and ensuring that users from one tenant cannot access another tenant's reports. I also encountered a Windows workerd startup issue during local testing, so I used dedicated tenancy tests and live Worker verification.

**3. Production insight:**  
Durable workflows need more than successful execution. Idempotency prevents duplicate work, approval checks must verify current permissions, and tenant isolation must be enforced at both the application and database levels. These safeguards make long-running business processes more reliable.