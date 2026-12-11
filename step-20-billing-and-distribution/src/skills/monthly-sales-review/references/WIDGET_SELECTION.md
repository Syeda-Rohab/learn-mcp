# MCP App Widget Selection Guide (Step 19 Library)

Pick the minimal widget combination that matches the user's intent instead of loading every panel at once:

- **`get_sales_kpis` (`KpiCard`, `ui://stockroom/kpi-card.html`):** Executive KPIs, quarter-over-quarter comparison, next-quarter forecast, threshold attainment, plus active UserState draft order and pending Neon bulk imports.
- **`get_sales_summary` (`SalesChart`, `ui://stockroom/sales-chart.html`):** Visual bars and breakdowns grouped by `month`, `product`, `customer`, or `overall`.
- **`list_orders` (`OrdersTable`, `ui://stockroom/orders-table.html`):** Filterable, cursor-paginated order history and customer lookup.
- **`open_order_form` (`OrderForm`, `ui://stockroom/order-form.html`):** Interactive form for placing a new order directly from chat.
- **`generate_sales_report` / `get_report_status` (`TaskStatus`, `ui://stockroom/task-status.html`):** Durable Cloudflare Workflow report progress, `input_required` confirmations, admin approval, and published report metrics.
- **No widget needed:** Policy citations (`search_sales_policy`), SKU semantic matches (`find_products`), event feeds (`list_recent_events`), or schema descriptions (`describe_schema`).
