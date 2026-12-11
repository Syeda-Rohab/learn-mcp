# MCP App Widget Selection Guide

Choose one focused widget per follow-up request:

- **`list_orders` (`OrdersTable`):** Use for browsing recent orders, checking order dates/customers/totals, or filtering/paginating orders.
- **`get_sales_summary` (`SalesChart`):** Use for monthly trends, revenue breakdowns by product/customer, or overall KPI comparisons.
- **`open_order_form` (`OrderForm`):** Use only when the user wants to create or enter a new order interactively without supplying customer and product IDs directly.
- **`generate_sales_report` (`TaskStatus`):** Use when a `sales.threshold_reached` event arrives (via MCP Events or `list_recent_events`) and managers want an executive monthly or multi-year sales report tracked as a durable Task.
- **No widget needed:** Use `list_recent_events`, `search_sales_policy`, or `find_products` directly for event polling, policy citations, or SKU lookups.
