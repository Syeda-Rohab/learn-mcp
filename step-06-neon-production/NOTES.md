Live MCP Server URL: https://learn-mcp-step-06.syeda-rohab.workers.dev/mcp

# Step 06: Production Data Tools on Neon — Hyperdrive, Writes, and Row-Level Security

## Database, Role & Hyperdrive Configuration
- **Cloudflare Worker:** `learn-mcp-step-06`
- **Cloudflare Hyperdrive:** `learn-mcp-step-06-hyperdrive` (`dc53b0699ce5489085040b5fdf02c8b6`)
  - Origin host: `ep-blue-block-bi0avdxz-pooler.c-5.ap-southeast-1.aws.neon.tech` (`neondb`)
  - Runtime role: `app_runtime` (`rolsuper = false`, `rolbypassrls = false`)
  - Query caching: **disabled** (`caching.disabled = true`) so SQL responses are never cached across companies
- **Neon Branch (`step-06`):**
  - Row-level security is **enabled and forced** (`relrowsecurity = true`, `relforcerowsecurity = true`) on all five business tables: `categories`, `customers`, `products`, `orders`, and `order_items`.
  - Policies (`tenant_categories`, `tenant_customers`, `tenant_products`, `tenant_orders`, `tenant_order_items`) enforce `org_id = current_setting('app.current_org_id', true)` for both `USING` and `WITH CHECK`, failing closed when unset.
  - [db/migrations/003_rls_and_role.sql](db/migrations/003_rls_and_role.sql) records the reference role and RLS DDL matching live Neon (not re-executed because `public.schema_migrations` does not exist on the `step-06` branch).

## Production Tools & Tenant Isolation (`src/sales.ts`)
- **`withOrg(orgId, work)`:** Opens a transaction (`BEGIN`), executes `SELECT set_config('app.current_org_id', $1, true)` scoped to the current transaction, runs tool queries, and commits (`COMMIT`, or `ROLLBACK` on error).
- **`list_orders`:** Supports optional `startDate`, `endDate`, `customer`, and `product` filters plus keyset cursor pagination (`limit` capped at 50, `nextCursor`, `hasMore`) and `readOnlyHint: true`.
- **`get_sales_summary`:** Supports `overall`, `month`, `product`, and `customer` breakdowns with optional date range filters and `readOnlyHint: true`.
- **`create_order`:** Validates `customer_id`, `product_id`, and `quantity`, runs inside one `withOrg` transaction copying `products.current_price` into `order_items.unit_price`, and returns recoverable `isError: true` responses with uniform `"Customer not found."` / `"Product not found."` messages regardless of whether an ID is missing or belongs to another company.

## Which Check Catches Which Bug
- **RLS + Data Matrix check:** Catches missing `ENABLE`/`FORCE ROW LEVEL SECURITY`, a permissive `WITH CHECK (true)` policy, or a query run outside `withOrg` (because `current_setting('app.current_org_id', true)` is unset and fails closed).
- **Query-level `org_id` check:** Catches a tool query that omits `org_id` from its `WHERE` or `JOIN` clause — a bug that RLS alone hides during normal runtime tests unless checked at the query/BYPASSRLS level.

## Verification Status
- `npm run typecheck`: passed (0 TypeScript errors).
- `npm run test:unit`: passed (9/9 unit tests covering `withOrg` commit/rollback, cross-tenant isolation, `create_order` recoverable/uniform errors, cursor validation, annotations, query-level `org_id` checks, and `003_rls_and_role.sql` verification).
- `npm test` (`@cloudflare/vitest-plugin`): blocked locally on Windows because `workerd` crashes at startup (`#0xc0000005` / outdated Microsoft Visual C++ Redistributable).
- **Claude (`claude.ai`) & ChatGPT (`chatgpt.com`) live MCP verification:** Connected `https://learn-mcp-step-06.syeda-rohab.workers.dev/mcp` via Better Auth OAuth in both clients against organization `dSbqg6gZGraaCjNxaFOA6JN1NLE0VQOF` (seeded in Neon under forced RLS via `set_config('app.current_org_id', ..., true)`). Initial tests confirmed forced RLS rejected cross-tenant `customer_id: 1` (`Customer not found.`); after seeding organization-scoped rows, both **Claude Free** and **ChatGPT Free** passed `list_orders` (pages 1 and 2 via `nextCursor`), `get_sales_summary` (`groupBy: "month"`), `create_order` (creating orders `3b35465b-cd9d-4609-8a81-4d40595e3c54` and `8fc371dc-6501-4b9b-b66f-a758c62ff15d`), and post-create `list_orders` verification. Genuine screenshots saved as `claude.png` and `chatgpt.png`.

## Reflection
- **What I learned:** Pooled Workers connections require per-transaction `set_config(..., true)` combined with `FORCE ROW LEVEL SECURITY`, disabled Hyperdrive query caching, and uniform `"not found"` errors to prevent cross-tenant leaks.
- **What was hard and how I got past it:** Aligning `src/sales.ts` with the live Neon `step-06` policies and `order_items` identity schema while `workerd` crashed on Windows; verifying the live catalog read-only in Neon Console and running `npm run test:unit` in Node isolated and resolved the code and config gaps.
- **What I will learn next on my own:** How to design Step 07's full multi-tenant architecture across shared RLS tables and dedicated per-company Neon databases through Hyperdrive.
