# Stockroom Intent-Driven Sales Dashboard — Design & Architecture (`learn-mcp-step-19`)

Instead of fixed navigation menus, Stockroom's assistant maps natural-language manager intents to server-verified tools, skills, data stores, and an approved library of **five composable MCP Apps React widgets** (`ui://stockroom/*.html`).

---

## 1. Approved Widget Library (`widgets/`)

| Component | Resource URI | Role & Purpose | Backed By |
| --- | --- | --- | --- |
| **KPI Card** (`KpiCard`) | `ui://stockroom/kpi-card.html` | Executive snapshot: period revenue, orders, units, AOV, period-over-period delta %, next-quarter run-rate forecast, sales-threshold progress, active draft order, and pending import batches. | Neon (`orders`, `order_items`, `company_settings`, `imports`) + `UserState` **Durable Object** |
| **Table** (`OrdersTable`) | `ui://stockroom/orders-table.html` | Filterable, cursor-paginated order records with customer names, dates, totals, and one-click customer follow-up. | Neon (`orders`, `customers`) under RLS |
| **Chart** (`SalesChart`) | `ui://stockroom/sales-chart.html` | Visual comparisons and breakdowns grouped by `month`, `product`, `customer`, or `overall`, with Revenue/Orders metric toggle. | Neon (`orders`, `order_items`, `products`, `customers`) |
| **Form** (`OrderForm`) | `ui://stockroom/order-form.html` | Interactive new-order entry pre-populated with authorized company customers and SKU catalog (`create_order` execution). | Neon (`customers`, `products`, `company_settings`) + write transaction & `EVENTS_QUEUE` |
| **Report** (`TaskStatus`) | `ui://stockroom/task-status.html` | Long-running report workflow status, `input_required` multi-year / admin approval prompt, and published executive report card. | **Cloudflare Workflow** (`GENERATE_SALES_REPORT`) + Neon `reports` + D1 admin verification |

---

## 2. Ten Example Intents -> Tools, Skills, Stores & Widgets

| # | Manager's Natural-Language Intent | Selected Tool(s) & Skill | Live Data Source(s) | Rendered Widget(s) |
| --- | --- | --- | --- | --- |
| **1** | *"How did we do this quarter vs last quarter, and what's our sales forecast?"* | `get_sales_kpis` (`horizon="quarter"`) | Neon (`orders`, `order_items`, `company_settings`) | **`KpiCard`** |
| **2** | *"Show our monthly revenue trend this year."* | `get_sales_summary` (`groupBy="month"`) | Neon (`orders`, `order_items`) | **`SalesChart`** |
| **3** | *"Which products and customers drove our sales?"* | `get_sales_summary` (`groupBy="product"`, `"customer"`) | Neon (`orders`, `order_items`, `products`, `customers`) | **`SalesChart`** |
| **4** | *"Show recent Stockroom orders and let me page through them."* | `list_orders` (`limit=20`, `cursor`) | Neon (`orders`, `customers`) | **`OrdersTable`** |
| **5** | *"Open a screen so I can enter a new order for a customer."* | `open_order_form` -> `create_order` | Neon (`customers`, `products`) | **`OrderForm`** |
| **6** | *"Show my active draft order alongside any pending CSV imports and KPIs."* | `get_sales_kpis` (`includeOperations=true`) | `UserState` **Durable Object** + Neon (`imports`, `orders`) | **`KpiCard`** |
| **7** | *"Run our monthly executive sales review against company targets."* | **`monthly-sales-review`** skill + `company-playbook` -> `get_sales_kpis` + `get_sales_summary` + `list_orders` | Neon (`company_playbook`, `orders`, `products`) | **`KpiCard`** + **`SalesChart`** + **`OrdersTable`** |
| **8** | *"Generate a 2025–2026 annual sales report and let me approve publishing it."* | `generate_sales_report` -> `respond_report_task` / `approve_report` | **Cloudflare Workflow** + Neon `reports` + D1 admin re-check | **`TaskStatus`** (Report) |
| **9** | *"What return credit applies to damaged stock in our sales policy?"* | `search_sales_policy` / `find_products` | Neon `pgvector` + Workers AI `bge-m3` | *(Text w/ verified citations or abstention)* |
| **10** | *"What sales threshold events fired recently, or did import `imp-12` finish?"* | `list_recent_events` / `get_import_status` | Neon `event_outbox` / `imports` (**Cloudflare Queues**) | *(Concise text status)* |

---

## 3. Governance & Multi-Tenant Guarantees

- **Tenant authority:** Every tool and widget interaction derives `{ orgId, userId, role, tier }` strictly from the verified OAuth token + live D1 `member` check (`resolveTenantContext`). Tool `inputSchema`s never accept `orgId` or `userId`, and widget `callServerTool` actions stay scoped to the caller's company.
- **Server-side aggregation:** `get_sales_kpis` and `get_sales_summary` aggregate totals and forecasts inside Postgres (`withTenantDb` + `app.current_org_id` + forced RLS) and send only compact summaries to the widget rather than streaming raw table dumps.
- **Untrusted text safety:** All five React widgets render untrusted customer names, product names, and CSV error strings strictly as JSX text through `sanitizeDisplayText()` — never HTML strings or `dangerouslySetInnerHTML`.
- **Standard MCP Apps portability:** All widgets use `@modelcontextprotocol/ext-apps/react` (`useApp`, `useDocumentTheme`, `useHostStyleVariables`) with zero client-specific SDK calls.
