---
name: monthly-sales-review
description: Guide Stockroom assistants to run a monthly sales review using revenue summaries, recent orders, interactive MCP App widgets, and concise actionable recommendations. Load when the user asks for a monthly sales review, performance report, or sales wrap-up.
---

# Monthly Sales Review

Use this procedure whenever a signed-in user asks for a monthly sales review or executive performance report. Keep all numbers grounded in tool outputs returned for the caller's company.

## Step-by-Step Procedure

1. **Load company-specific targets & rules:** If `company-playbook` is available and approved in the session, inspect it for this company's currency, target threshold, product terms, and sign-off rules.
2. **Pull revenue metrics (`get_sales_summary`):**
   - Call `get_sales_summary` with `groupBy: "month"` (displays the interactive `SalesChart` widget).
   - Call `get_sales_summary` with `groupBy: "product"` or `"customer"` if the user asks which products or accounts drove the month.
3. **Inspect itemized activity (`list_orders`):**
   - Call `list_orders` with `limit: 20` (displays the interactive `OrdersTable` widget) to confirm recent customer orders and order totals.
4. **Choose the right follow-up widget:** Read `references/WIDGET_SELECTION.md` when choosing between `OrdersTable`, `SalesChart`, and `OrderForm` (`open_order_form`) for follow-up requests.
5. **Write the executive summary:**
   - Report total orders, units sold, and revenue exactly as returned by `get_sales_summary` (never re-sum in prose).
   - Compare revenue against the company's target threshold if loaded.
   - End with 2–3 concise, practical next-step recommendations anchored to observed order/product trends.
