Live MCP Server URL: https://learn-mcp-step-09.syeda-rohab.workers.dev/mcp

# Step 09: Generative UI with MCP Apps

## Architecture & Provisioned Resources (Free Plans Only)
- **Cloudflare Worker:** `learn-mcp-step-09` (`compatibility_date: 2026-12-10`, configured in [wrangler.jsonc](wrangler.jsonc))
- **D1 Auth Database:** `learn-mcp-step-09-auth` (`4188e80b-4d3d-4ec3-aee7-260566893ff2`, Better Auth + organization + OAuth tables migrated via `/migrate`)
- **Workers KV:** `learn-mcp-step-09-notes` (`7a413b7ac74449a58355bbfd7841ec92`)
- **Neon Branch:** `step-09` (`br-ancient-brook-biwcryz9`, parent `step-08`, Auto-delete disabled / `Expires: Never`)
  - Shared DB `neondb` via Hyperdrive `learn-mcp-step-09-shared` (`4866393ea124432cb9dd919bcae9c38c`, caching disabled)
  - Enterprise DB `neondb_enterprise` via Hyperdrive `learn-mcp-step-09-enterprise` (`1d48c9089c7147f996c6f6593dda4014`, caching disabled)

## Three Fixed React Widgets (`@modelcontextprotocol/ext-apps`)
Each widget is bundled into a self-contained single-file HTML asset by [scripts/build-widgets.mjs](scripts/build-widgets.mjs) (using React 19, Vite 8, `@vitejs/plugin-react`, and `vite-plugin-singlefile`, exported to [src/generated/widgets.ts](src/generated/widgets.ts)) and served with `RESOURCE_MIME_TYPE` (`text/html;profile=mcp-app`) and empty CSP (`connectDomains: []`, `resourceDomains: []`):

| Widget | `ui://` Resource | Linked MCP Tool | Client-to-Server / Text Fallback Behavior |
| --- | --- | --- | --- |
| `OrdersTable` | `ui://stockroom/orders-table.html` | `list_orders` | Filters rows safely in JSX, paginates via `app.callServerTool("list_orders")`, requests follow-ups via `app.sendMessage()`, returns JSON + text summary fallback |
| `SalesChart` | `ui://stockroom/sales-chart.html` | `get_sales_summary` | Renders KPI cards + responsive bars, switches `groupBy` (`month`/`product`/`customer`/`overall`) via `app.callServerTool("get_sales_summary")`, toggles Revenue/Units |
| `OrderForm` | `ui://stockroom/order-form.html` | `open_order_form` | Pre-loads only the signed-in company's customers & products, submits via `app.callServerTool("create_order")`, updates model context with `app.updateModelContext()` |

- **Portability & Security:** Uses only standard `@modelcontextprotocol/ext-apps` APIs (`useApp`, `useHostStyleVariables`, `useDocumentTheme`, `registerAppTool`, `registerAppResource`), with zero `window.openai` calls and zero `innerHTML`/`dangerouslySetInnerHTML`. Every tool independently resolves `{ orgId, userId, role, tier, dbBinding }` via [resolveTenantContext](src/tenant.ts) and runs inside [withTenantDb](src/tenantRouter.ts) (`app.current_org_id` + forced RLS).

## Verification & Client Testing
- **Widget build (`npm run build:widgets`):** built all 3 single-file HTML bundles (`435.9 KiB`, `436.4 KiB`, `436.2 KiB`).
- **TypeScript (`tsc --noEmit` & `tsc -p tsconfig.widgets.json --noEmit`):** passed (`0` errors on server and widgets).
- **MCP Apps + cross-tenant tests (`npm run test:tenancy`):** **4/4 passed** in [test/tenancy/cross-tenant.test.ts](test/tenancy/cross-tenant.test.ts) (MIME types/CSP/self-contained bundles, `_meta.ui` linkage + text fallbacks, shared vs enterprise tenant isolation, cross-tenant `create_order` refusal, and zero client-specific or `innerHTML` usage).
- **Live OAuth + `/mcp` verification (`https://learn-mcp-step-09.syeda-rohab.workers.dev/mcp`):**
  - Unauthenticated `POST /mcp` returns `HTTP 401`.
  - Authenticated `tools/list`, `resources/list`, and `resources/read` confirm all 3 `ui://` resources (`text/html;profile=mcp-app`) and `_meta.ui.resourceUri` links.
  - Shared-tier Alpha vs enterprise-tier Beta `list_orders`, `get_sales_summary`, `open_order_form`, and cross-tenant `create_order` refusal (`Customer not found.`) passed.
- **Claude Free ([claude.png](claude.png)):** Connected as `alpha.owner@stockroom.test` (`Alpha Owner's Company`, `shared` tier); all 3 widgets rendered natively inside Claude's `claudemcpcontent.com` sandboxed iframe (`OrdersTable`, `SalesChart`, and `OrderForm`), and clicking `Submit Order` inside `OrderForm` invoked `create_order` cleanly (`Order created: 094fc67a-a01a-41da-b543-2c76960cb298`). Note: the automated browser screenshot shows a dark redaction rectangle over the left side of the cross-origin iframe due to sandbox screenshot masking; you can recapture an unmasked native screenshot from your live chat if desired. Disconnected temporary connector afterward (`0` remaining).
- **ChatGPT Free ([chatgpt.png](chatgpt.png)):** Connected as `beta.owner@stockroom.test` (`Beta Enterprise's Company`, `enterprise` tier); all 3 widgets (`OrdersTable`, `SalesChart`, `OrderForm`) rendered visually inside ChatGPT's sandboxed iframe with no text-only fallback; [chatgpt.png](chatgpt.png) captures `SalesChart` showing `enterprise tier`, `3` orders, `5` units sold, and `60000.00` revenue. Disconnected temporary connector afterward (`Learn MCP Step 06` preserved).
- **Local Windows `workerd` limitation:** `vitest run` (`@cloudflare/vitest-plugin`) remains blocked on this Windows PC by an outdated Microsoft Visual C++ Redistributable (`#0xc0000005`), whereas `npm run test:tenancy` tests the MCP Apps server and tenant boundaries in Node (`4/4` passing).

## Reflection
- **What I learned:** Shipping self-contained React + `@modelcontextprotocol/ext-apps` HTML bundles as `ui://` resources with strict empty CSP and `_meta.ui.resourceUri` lets one codebase render native interactive tables, charts, and tool-calling forms in both Claude and ChatGPT while keeping a complete text/JSON fallback.
- **What was hard and how I got past it:** Bundling React 19 widgets without hitting Cloudflare Worker filesystem errors or CSP script blocks; compiling each widget with Vite + `vite-plugin-singlefile` into inline HTML strings exported from `src/generated/widgets.ts` solved both cleanly.
- **What I will learn next on my own:** How to package company workflows and per-tenant procedures as reusable Skills over MCP in Step 10 while enforcing private cache scopes so one company's skills never leak to another.
