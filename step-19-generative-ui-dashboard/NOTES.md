Live MCP Server URL: https://learn-mcp-step-19.syedarohaba.workers.dev/mcp

# Step 19: Generative UI: An Intent-Driven Sales Dashboard — Build Notes

- **Live MCP URL:** `https://learn-mcp-step-19.syedarohaba.workers.dev/mcp` (Version ID: `244b988f-a83d-490c-96bc-dc15aeaea377`)

---

## 1. Architecture, Composable Widget Library & Intent Mapping

- **10-Intent Architecture Brief:** [DASHBOARD_DESIGN.md](DASHBOARD_DESIGN.md) maps 10 natural-language manager intents across tools, skills, data stores, and approved React widgets.
- **5-Widget Composable Library (`widgets/`, built via `scripts/build-widgets.mjs` into `src/generated/widgets.ts`):**
  1. **`KpiCard` (`ui://stockroom/kpi-card.html`, paired with new `get_sales_kpis` tool):** Server-computed revenue, orders, units, AOV, prior-period % delta, 90-day next-quarter run-rate forecast, threshold attainment bar, top product/customer drivers, active `UserState` **Durable Object** draft summary, and **Neon** `imports` batch counts — with interactive window toggles (`30d`, `quarter`, `ytd`, `all`) and `sendMessage` follow-up actions.
  2. **`OrdersTable` (`ui://stockroom/orders-table.html`, `list_orders`):** Client-side filter + cursor pagination + customer follow-up trigger.
  3. **`SalesChart` (`ui://stockroom/sales-chart.html`, `get_sales_summary`):** Visual breakdowns (`month`, `product`, `customer`, `overall`) + Revenue/Units toggle.
  4. **`OrderForm` (`ui://stockroom/order-form.html`, `open_order_form`):** Pre-populated customer/SKU selector executing `create_order`.
  5. **`TaskStatus` (`ui://stockroom/task-status.html`, `generate_sales_report` / `get_report_status`):** Durable Cloudflare Workflow progress, `input_required`, admin approval, and published summary.
- **Shared Primitives & Security:** Extracted `WidgetFrame`, `MetricTile`, and `WidgetStateBox` into [WidgetPrimitives.tsx](widgets/shared/WidgetPrimitives.tsx); all widgets render untrusted text strictly through `sanitizeDisplayText()` (zero `dangerouslySetInnerHTML`, zero `window.openai`), and `get_sales_kpis` accepts no `orgId` or `userId` parameters (`resolveTenantContext` + forced Postgres RLS).
- **Wired Skill:** Updated `monthly-sales-review` ([SKILL.md](src/skills/monthly-sales-review/SKILL.md) + [WIDGET_SELECTION.md](src/skills/monthly-sales-review/references/WIDGET_SELECTION.md)) to route quarterly/executive review intents through `KpiCard`, `SalesChart`, `OrdersTable`, `OrderForm`, and `TaskStatus`.

---

## 2. Provisioned Free-Tier Resources (`$0`, Account #2)

| Resource | Identifier / Config | Cost |
| --- | --- | --- |
| Cloudflare Account #2 | `syedarohaba@gmail.com` (`575683a94153bcc42c7c5b28455ad430`, `0` paid subscriptions) | **$0** |
| Worker & Workflow | `learn-mcp-step-19`, `learn-mcp-step-19-generate-sales-report` (`compatibility_date: "2026-12-11"`) | **$0** |
| D1 Auth Database | `learn-mcp-step-19-auth` (`d2a06fb6-7e51-4b3d-b4c4-ebc5829e5893`, 15 Better Auth tables migrated) | **$0** |
| KV Namespace & DO | `learn-mcp-step-19-notes` (`9129b945fcfb43aba8be831c7442ba36`), Durable Object `UserState` | **$0** |
| Queues & DLQs | `learn-mcp-step-19-order-imports` (+ `-dlq`), `learn-mcp-step-19-events` (+ `-dlq`) | **$0** |
| Neon Free Databases | `step19_neondb` & `step19_neondb_enterprise`, runtime role `app_runtime_step19` (`rolsuper: false, rolbypassrls: false`, `13/13` forced RLS tables) | **$0** |

---

## 3. Verification, Evaluation & Client Screenshot Results

- **`bash scripts/check-architecture.sh`:** Passed (`0` violations across all 6 architecture rules).
- **`npm run typecheck`:** Passed (`0` errors across `wrangler types`, `tsc`, and `tsconfig.widgets.json`).
- **`USE_TEST_EMBEDDER=1 npm run test:tenancy`:** **Passed `6/6` files, `24/24` tests** (`dashboard-kpis` `1/1`, `observability` `3/3`, `mcp-integration` `1/1`, `events` `4/4`, `cross-tenant` `6/6`, `security` `9/9`).
- **`npm run evals` & `npm run eval:dashboard`:** Both passed cleanly (`30` baseline prompts + `20` Step 19 dashboard prompts validated in `$0` zero-cost mode).
- **`npx wrangler deploy --dry-run --outdir dist`:** Passed cleanly.
- **`npx vitest run --no-file-parallelism` (`vitest.config.mts`):** Fails locally on Windows due to `#0xc0000005` `workerd` startup crash (missing/outdated VC++ Redistributable).
- **Live Endpoint & Cross-Tenant Proof (`https://learn-mcp-step-19.syedarohaba.workers.dev/mcp`):**
  - `37` tools, all `5` `ui://stockroom/*.html` resources live, OAuth PRM `200`, unauthenticated `POST /mcp` `401`.
  - Alpha `get_sales_kpis` returned live Neon revenue (`PKR 4,400`, `2` orders, `88%` threshold) combined with live `UserState` DO active draft (`6` items, `PKR 6,600`), while Beta returned `orders: 0, revenue: 0, hasDraft: false`.
- **Cross-Client Showcase & Evaluations ([evals/dashboard-results.md](evals/dashboard-results.md)):**
  - **Claude Free ([claude.png](claude.png)):** Connected to `learn-mcp-step-19`, executed two distinct intents side-by-side (`get_sales_kpis` rendering `KpiCard` and `get_sales_summary` rendering `SalesChart`), and matched every tested batch intent cleanly. *(Claude Desktop was not installed on this machine.)*
  - **ChatGPT Free ([chatgpt.png](chatgpt.png)):** Connected to `learn-mcp-step-19`, rendered both `Executive Sales KPIs` (`KpiCard`) and `Sales Chart` (`SalesChart`) in one unredacted view, and matched every tested batch intent cleanly.

---

## 4. Retrospective: Where Generative UI Helps vs. Where Fixed UI Is Better

- **Where Generative UI (`Intent -> Tool + Composable Widget`) worked well:** Exploratory executive workflows—asking *"how did we do this quarter, what's our forecast, and what's in my draft?"* followed by *"chart monthly revenue"*—worked naturally without menus. Letting the model choose between a compact `KpiCard`, a `SalesChart`, or an `OrdersTable` while computing aggregates cleanly on the server kept chat responses fast and context-sized.
- **Where a Fixed UI was better:** Multi-field transactional order creation (`OrderForm`) and multi-step human-in-the-loop approval flows (`TaskStatus`) still rely on predictable, fixed React forms, explicit state machines, and deterministic server-side scope/role gates—generative routing should pick *which* approved component to show, never invent UI security rules or HTML on the fly.

---

### Learner Reflection

- **What I learned:** I learned how to turn an MCP server into an intent-driven sales dashboard by building a fifth composable widget (`KpiCard` backed by server-aggregated Neon KPIs + `UserState` Durable Object drafts) alongside unified shared React primitives so the model picks the right screen without navigation chrome.
- **Challenges faced:** Our first live probe on `get_sales_kpis` returned an empty structured payload because the table from Step 12 was named `imports` (`008_bulk_imports.sql`) rather than `bulk_imports`, and Wrangler initially rejected `compatibility_date` `2026-12-12` since PKT (`UTC+5`) was ahead of UTC `2026-12-11`; live verification caught both immediately.
- **What I will learn next:** Next, I will move on to Step 20 to add Stripe test-mode billing plans, per-plan usage limits, and directory listing preparation on top of the dashboard server.
