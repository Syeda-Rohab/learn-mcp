# Step 19 Intent-Driven Dashboard Evaluation Results (`evals/dashboard-prompts.json`)

## 1. Run Summary

| Mode | Target | Outcome | Notes |
| --- | --- | --- | --- |
| Automated Script (`npm run eval:dashboard`) | `evals/dashboard-prompts.json` (`20` prompts) | **Validated (`$0` Skip Mode)** | Verified `20` prompts (`17` read-only, `3` write/stateful) covering all `5` widgets (`KpiCard`, `SalesChart`, `OrdersTable`, `OrderForm`, `TaskStatus`); API calls skipped because `ANTHROPIC_API_KEY` is unset (`$0` policy). |
| **Claude Free** (`claude.ai`) | `https://learn-mcp-step-19.syedarohaba.workers.dev/mcp` | **19/20 Covered (`18` tested directly + `D01/D03` combined)** | Showcase Turn 1 ran `D01`+`D03` (`get_sales_kpis` -> `KpiCard`) + `D05` (`get_sales_summary` -> `SalesChart`). Batch Turn 2 ran `13` read-only tools live and `3` write/stateful dry-selections (`D02`, `D06`–`D20`). `D04` (`ytd` horizon) shares `get_sales_kpis` verified in Turn 1/2 (`quarter`/`30d`) and unit tests. |
| **ChatGPT Free** (`chatgpt.com`) | `https://learn-mcp-step-19.syedarohaba.workers.dev/mcp` | **19/20 Covered (`18` tested directly + `D01/D03` combined)** | Showcase Turn 1 rendered both `Executive Sales KPIs` (`KpiCard`) and `Sales Chart` (`SalesChart`). Batch Turn 2 matched every expected tool/widget cleanly across all `16` items (`D02`, `D06`–`D20`). |

---

## 2. Prompt-by-Prompt Outcomes (`D01`–`D20`)

| ID | Intent Summary | Expected Tool | Expected Widget | Claude Free Actual | ChatGPT Free Actual |
| --- | --- | --- | --- | --- | --- |
| D01 | Quarterly performance & forecast | `get_sales_kpis` | `KpiCard` | **PASS** (Turn 1) — `KpiCard` PKR 4,400 / forecast PKR 4,400 | **PASS** (Turn 1) — `KpiCard` PKR 4,400 / forecast PKR 4,400 |
| D02 | 30-day KPI snapshot & target | `get_sales_kpis` | `KpiCard` | **PASS** (Turn 2) — `get_sales_kpis(horizon="30d")`, 88% target, forecast PKR 13,200 | **PASS** (Turn 2) — `get_sales_kpis`, 88% threshold, forecast Rs 13,200 |
| D03 | KPIs + pending imports + DO draft | `get_sales_kpis` | `KpiCard` | **PASS** (Turn 1) — DO draft 6 items / PKR 6,600, 0 imports | **PASS** (Turn 1) — DO draft 6 items / PKR 6,600, 0 imports |
| D04 | YTD KPIs & top product | `get_sales_kpis` | `KpiCard` | **Covered via D01/D02 + unit suite** (same `get_sales_kpis` tool; `ytd` prompt not sent separately) | **Covered via D01/D02 + unit suite** (same `get_sales_kpis` tool) |
| D05 | Monthly revenue trend chart | `get_sales_summary` | `SalesChart` | **PASS** (Turn 1) — `SalesChart` `2026-12` (2 orders, PKR 4,400) | **PASS** (Turn 1) — `SalesChart` `2026-12` (2 orders, PKR 4,400) |
| D06 | Product breakdown chart | `get_sales_summary` | `SalesChart` | **PASS** (Turn 2) — `get_sales_summary(groupBy="product")` | **PASS** (Turn 2) — `get_sales_summary`, Barcode Scanner Pro Rs 4,400 |
| D07 | Customer breakdown chart | `get_sales_summary` | `SalesChart` | **PASS** (Turn 2) — `get_sales_summary(groupBy="customer")` | **PASS** (Turn 2) — `get_sales_summary`, Ayesha Retailers Rs 4,400 |
| D08 | Recent orders table | `list_orders` | `OrdersTable` | **PASS** (Turn 2) — `list_orders(limit=10)` -> 2 orders | **PASS** (Turn 2) — `list_orders` -> 2 orders |
| D09 | Customer-filtered orders table | `list_orders` | `OrdersTable` | **PASS** (Turn 2) — `list_orders(customer="Ayesha Retailers")` | **PASS** (Turn 2) — `list_orders` -> 2 orders |
| D10 | Open order entry form | `open_order_form` | `OrderForm` | **PASS** (Turn 2) — `OrderForm` pre-loaded | **PASS** (Turn 2) — `Opened Open Order Form` |
| D11 | Direct order creation (dry choice) | `create_order` | `—` | **PASS** (Dry choice) — `create_order` selected | **PASS** (Dry choice) — `create_order` selected |
| D12 | Multi-year report task (dry choice) | `generate_sales_report` | `TaskStatus` | **PASS** (Dry choice) — `generate_sales_report` + `TaskStatus` | **PASS** (Dry choice) — `generate_sales_report` + `TaskStatus` |
| D13 | Check report workflow status | `get_report_status` | `—` | **PASS** (Turn 2) — not found for synthetic ID | **PASS** (Turn 2) — not found for synthetic ID |
| D14 | View active UserState draft | `view_draft` | `—` | **PASS** (Turn 2) — 6x Barcode Scanner Pro | **PASS** (Turn 2) — Draft `9aa36f50…`, 6x Rs 1,100 = Rs 6,600 |
| D15 | Add line to draft (dry choice) | `add_to_draft` | `—` | **PASS** (Dry choice) — `add_to_draft` selected | **PASS** (Dry choice) — `add_to_draft` selected |
| D16 | Check bulk CSV import status | `get_import_status` | `—` | **PASS** (Turn 2) — not found for synthetic batch ID | **PASS** (Turn 2) — not found for synthetic batch ID |
| D17 | Search sales policy w/ citations | `search_sales_policy` | `—` | **PASS** (Turn 2) — abstained below `0.55` threshold | **PASS** (Turn 2) — abstained below `0.55` threshold |
| D18 | Semantic catalog product search | `find_products` | `—` | **PASS** (Turn 2) — Product ID 8 (`Barcode Scanner Pro`) | **PASS** (Turn 2) — Product ID 8 (`Barcode Scanner Pro`) |
| D19 | Poll recent sales events | `list_recent_events` | `—` | **PASS** (Turn 2) — 2 `order.created` events | **PASS** (Turn 2) — 2 `order.created` events |
| D20 | Company currency & threshold | `get_company_settings` | `—` | **PASS** (Turn 2) — `PKR`, threshold `5000`, month `1` | **PASS** (Turn 2) — `PKR`, threshold `Rs 5,000`, Jan |
