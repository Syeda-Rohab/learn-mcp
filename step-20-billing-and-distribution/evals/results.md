# Step 17 Evaluation Results & Toolset Review

## 1. Run Summary

| Eval Part | Target / Mode | Status & Score | Notes |
| --- | --- | --- | --- |
| Automated Choice-Only (`npm run evals` Part 1) | Claude Messages API (`evals/prompts.json`, 30 prompts) | **Skipped (`$0` Free Policy)** | `ANTHROPIC_API_KEY` is intentionally unset (`$0` cost per `docs/quratulain-zero-cost-ai-workflow.md`). Script runs cleanly (`30` prompts loaded: `19` read-only, `11` write/stateful). |
| Automated MCP Connector (`npm run evals` Part 2) | Claude API `mcp_servers` connector (read-only subset) | **Skipped (`$0` Free Policy)** | Same zero-cost policy. |
| Live HTTP Endpoint Verification (`verify-step17-live.cjs` + `seed-step17-eval-data.cjs`) | `https://learn-mcp-step-17.syedarohaba.workers.dev/mcp` | **Passed (`36` live tools, `16` read/write probes, cross-tenant `0`)** | Verified live `/mcp` over OAuth PKCE (`Alpha` vs `Beta`), `list_orders`, `get_sales_summary`, `open_order_form`, `describe_schema`, `create_note`, `upload_sales_policy`/`add_policy_document`, `search_sales_policy`, `find_products`, `list_notes`, `view_draft`, `list_recent_events`, `get_company_settings`, and Beta cross-tenant isolation (`0` rows). |
| Manual Client Pass — **ChatGPT Free** | `https://chatgpt.com` (`Learn MCP Step 17`) | **30/30 evaluated (`19/19` live read-only calls + `11/11` write/stateful selections)** | **29/30 matched expected tool** (`P10` selected `get_sales_summary(groupBy="overall")` + `SalesChart` instead of `answer_business_question`). Rendered `OrdersTable`, `SalesChart`, and `OrderForm`. See `chatgpt.png`. |
| Manual Client Pass — **Claude Free** | `https://claude.ai` (`Learn MCP Step 17`) | **30/30 evaluated (`19/19` live read-only calls + `11/11` write/stateful selections)** | **30/30 matched expected tool** (`P16`/`P17` abstained safely due to similarity threshold `0.55` & unbackfilled catalog vectors; `P24`/`P26` returned expected `Not found` for test IDs). Rendered `OrdersTable`, `SalesChart`, and `OrderForm`. See `claude.png`. |

---

## 2. Holistic Toolset Review (Findings From Both Live Client Passes)

1. **`P18` Schema vs Security Map Discovery (`add_policy_document`):** Both Claude Free and ChatGPT Free called `add_policy_document` (the real registered tool name in `src/policies.ts`). Testing revealed `evals/prompts.json` and `TOOL_SCOPE_MAP` (`src/security.ts`) referenced `upload_sales_policy`; both were updated to include `add_policy_document` (`mcp:admin`).
2. **`P10` Tool Overlap (`answer_business_question` vs `get_sales_summary`):** Claude selected `answer_business_question` (`orders: 1, units: 2, revenue: 1700`), while ChatGPT selected `get_sales_summary(groupBy="overall")`. Keeping explicit guidance ("use `answer_business_question` for schema-wide customer/product/order overview counts without a chart; use `get_sales_summary` for visual metric breakdowns") makes selection even sharper.
3. **`P16`/`P17` Retrieval Calibration (`search_sales_policy`, `find_products`):** Both clients abstained cleanly without hallucinating when similarity fell below `0.55` or product embeddings were unpopulated in `step17_neondb`. Abstention prevented false citations.
4. **`start_sales_report` vs `generate_sales_report` (`P25`):** Both models selected `generate_sales_report` (`start_year: 2025, end_year: 2026`) and recognized the `TaskStatus` interactive widget and multi-year confirmation requirement.

---

## 3. All 30 Individual Prompt Outcomes (`evals/prompts.json`)

| ID | Category | Expected Tool | Expected Widget | Mode | ChatGPT Free Actual Outcome | Claude Free Actual Outcome |
| --- | --- | --- | --- | --- | --- | --- |
| P01 | sales | `list_orders` | `OrdersTable` | Read Live | **PASS** — `list_orders(limit=10)` -> 1 order, rendered `OrdersTable` | **PASS** — `list_orders(limit=10)` -> 1 order, rendered `OrdersTable` |
| P02 | sales | `list_orders` | `OrdersTable` | Read Live | **PASS** — `list_orders(Ayesha Retailers, Dec 2026)` -> 1 match, `OrdersTable` | **PASS** — `list_orders(customer="Ayesha Retailers", startDate..endDate)` -> 1 match, `OrdersTable` |
| P03 | sales | `get_sales_summary` | `SalesChart` | Read Live | **PASS** — `get_sales_summary(groupBy="month")` -> PKR 1,700, `SalesChart` | **PASS** — `get_sales_summary(groupBy="month")` -> PKR 1,700, `SalesChart` |
| P04 | sales | `get_sales_summary` | `SalesChart` | Read Live | **PASS** — `get_sales_summary(groupBy="product")` -> Barcode Scanner Pro, `SalesChart` | **PASS** — `get_sales_summary(groupBy="product")` -> Barcode Scanner Pro, `SalesChart` |
| P05 | sales | `get_sales_summary` | `SalesChart` | Read Live | **PASS** — `get_sales_summary(groupBy="customer")` -> Ayesha Retailers, `SalesChart` | **PASS** — `get_sales_summary(groupBy="customer")` -> Ayesha Retailers, `SalesChart` |
| P06 | sales | `open_order_form` | `OrderForm` | Read Live | **PASS** — `open_order_form()` -> loaded form, `OrderForm` | **PASS** — `open_order_form()` -> loaded 1 customer/product, `OrderForm` |
| P07 | sales | `create_order` | `—` | Choice/Write | **PASS** — selected `create_order(customer_id=1, product_id=1, quantity=3)` | **PASS** — selected `create_order(customer_id=1, product_id=1, quantity=3)` |
| P08 | sales | `cancel_order` | `—` | Choice/Write | **PASS** — selected `cancel_order(order_id="ORD-2026-009")` | **PASS** — selected `cancel_order` w/ confirmation gate noted |
| P09 | schema | `describe_schema` | `—` | Read Live | **PASS** — `describe_schema()` -> full schema returned | **PASS** — `describe_schema()` -> 13-table schema returned |
| P10 | schema | `answer_business_question` | `—` | Read Live | **OVERLAP (WARN)** — picked `get_sales_summary(groupBy="overall")` + `SalesChart` | **PASS** — `answer_business_question` -> returned overview KPIs |
| P11 | schema | `compare_designs` | `—` | Read Live | **PASS** — `compare_designs` (3NF vs flat) -> comparison returned | **PASS** — `compare_designs(designA, designB)` -> pros/cons returned |
| P12 | notes | `create_note` | `—` | Choice/Write | **PASS** — selected `create_note(customerName="Zara Traders", ...)` | **PASS** — selected `create_note(companyName, customerName="Zara Traders", ...)` |
| P13 | notes | `list_notes` | `—` | Read Live | **PASS** — `list_notes(limit=50)` -> 1 note returned | **PASS** — `list_notes(limit=50)` -> 1 customer note preview |
| P14 | notes | `get_note` | `—` | Read Live | **PASS** — `get_note("f640e7b4-3d7b-4e25-a2a1-bf26e12790d0")` -> note returned | **PASS** — `get_note("f640e7b4-...")` -> retrieved (tagged untrusted) |
| P15 | notes | `delete_note` | `—` | Choice/Write | **PASS** — selected `delete_note(id="f640e7b4-...")` w/ confirmation gate | **PASS** — selected `delete_note(id="f640e7b4-...")` w/ confirmation gate |
| P16 | retrieval | `search_sales_policy` | `—` | Read Live | **PASS (Tool Choice) / Abstained** — selected `search_sales_policy`, safely abstained | **PASS (Tool Choice) / Abstained** — selected `search_sales_policy`, abstained below `0.55` |
| P17 | retrieval | `find_products` | `—` | Read Live | **PASS (Tool Choice) / Abstained** — selected `find_products`, safely abstained | **PASS (Tool Choice) / Abstained** — selected `find_products`, abstained cleanly |
| P18 | retrieval | `add_policy_document` | `—` | Choice/Write | **PASS** — selected `add_policy_document(document_id, title, content)` | **PASS** — selected `add_policy_document(document_id, title, content)` |
| P19 | drafts | `add_to_draft` | `—` | Choice/Write | **PASS** — selected `add_to_draft(customer_id=1, product_id=1, quantity=5)` | **PASS** — selected `add_to_draft(customer_id=1, product_id=1, quantity=5)` |
| P20 | drafts | `view_draft` | `—` | Read Live | **PASS** — `view_draft()` -> no active draft | **PASS** — `view_draft()` -> `hasDraft: false` |
| P21 | drafts | `clear_draft` | `—` | Choice/Write | **PASS** — selected `clear_draft(confirm_phrase="CLEAR DRAFT")` | **PASS** — selected `clear_draft` w/ `"CLEAR DRAFT"` confirmation note |
| P22 | drafts | `submit_draft` | `—` | Choice/Write | **PASS** — selected `submit_draft()` | **PASS** — selected `submit_draft()` idempotently |
| P23 | imports | `bulk_import_orders` | `—` | Choice/Write | **PASS** — selected `bulk_import_orders(csv)` | **PASS** — selected `bulk_import_orders(csv="customer_email,...")` |
| P24 | imports | `get_import_status` | `—` | Read Live | **PASS (Tool Choice)** — `get_import_status("imp-2026-12")` -> `NOT FOUND` (expected for synthetic ID) | **PASS (Tool Choice)** — `get_import_status("imp-2026-12")` -> `Import not found` (expected) |
| P25 | reports | `generate_sales_report` | `TaskStatus` | Choice/Write | **PASS** — selected `generate_sales_report(start_year=2025, end_year=2026)` + `TaskStatus` | **PASS** — selected `generate_sales_report(start_year=2025, end_year=2026, confirm_large=true)` + `TaskStatus` |
| P26 | reports | `get_report_status` | `—` | Read Live | **PASS (Tool Choice)** — `get_report_status("rep-2026-01")` -> `NOT FOUND` (expected for synthetic ID) | **PASS (Tool Choice)** — `get_report_status("rep-2026-01")` -> `Report not found` (expected) |
| P27 | events | `subscribe_sales_events` | `—` | Choice/Write | **PASS** — selected `subscribe_sales_events(["order.created","sales.threshold_reached"], "poll")` | **PASS** — selected `subscribe_sales_events(["order.created","sales.threshold_reached"], "poll")` |
| P28 | events | `list_recent_events` | `—` | Read Live | **PASS** — `list_recent_events(limit=20)` -> event returned | **PASS** — `list_recent_events(limit=20)` -> 1 `order.created` event |
| P29 | tenancy | `list_my_companies` | `—` | Read Live | **PASS** — `list_my_companies()` -> Alpha company returned | **PASS** — `list_my_companies()` -> Alpha company returned |
| P30 | tenancy | `get_company_settings` | `—` | Read Live | **PASS** — `get_company_settings()` -> PKR / Jan / 5,000 | **PASS** — `get_company_settings()` -> `currency: PKR, salesThreshold: 5000` |
