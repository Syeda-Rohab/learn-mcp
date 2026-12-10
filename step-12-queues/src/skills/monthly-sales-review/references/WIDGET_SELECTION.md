# MCP App Widget Selection Guide

Choose one focused widget per follow-up request:

- **`list_orders` (`OrdersTable`):** Use for browsing recent orders, checking order dates/customers/totals, or filtering/paginating orders.
- **`get_sales_summary` (`SalesChart`):** Use for monthly trends, revenue breakdowns by product/customer, or overall KPI comparisons.
- **`open_order_form` (`OrderForm`):** Use only when the user wants to create or enter a new order interactively without supplying customer and product IDs directly.
- **No widget needed:** Use `search_sales_policy` or `find_products` directly for policy citations, SKU lookups, or quick factual answers.
