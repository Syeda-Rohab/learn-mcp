Live MCP Server URL: https://learn-mcp-step-21.syedarohaba.workers.dev/mcp

# Step 21: Capstone — Stockroom Inventory MCP App

- **Live MCP URL:** `https://learn-mcp-step-21.syedarohaba.workers.dev/mcp` (Version ID: `928798e7-0558-4ec5-8939-27d132d48895`)
- **CI Workflow:** [.github/workflows/step-21-tests.yml](../.github/workflows/step-21-tests.yml)
- **Threat Model:** [SECURITY.md](SECURITY.md) | **Architecture Rules:** [ARCHITECTURE.md](ARCHITECTURE.md) | **Client Handover:** [CLIENT.md](CLIENT.md) | **Evals:** [evals/results.md](evals/results.md)

---

## 1. Architecture Diagram & Core + 2 Extras Design

```mermaid
flowchart TB
  Clients["Claude & ChatGPT (OAuth 2.1 + PKCE)"] -->|"Streamable HTTP /mcp"| Worker["Cloudflare Worker: learn-mcp-step-21"]
  Worker -->|"verifyTokenClaims + member/role check"| D1[("D1 Auth DB: learn-mcp-step-21-auth")]
  Worker -->|"set_config('app.current_org_id', orgId)"| Neon[("Neon Postgres step21_inventory (7 Forced-RLS 3NF Tables)")]
  Worker -->|"Extra 1: org:<orgId>:user:<userId>"| DO["UserState Durable Object (PO Drafts + 20/min Rate Limit)"]
  Worker -->|"Extra 2: org:<orgId>:settings & :suppliers"| KV["Workers KV (60s Tenant Cache)"]
  Worker -->|"Intent -> ui://stockroom/*.html"| Widgets["4 React Widgets (StockTable, ReorderForm, PurchaseOrderCard, InventoryKpis)"]
```

### Core Requirements (All 9 Built)
1. **Remote server & good tools (`src/inventory.ts`):** `list_stock`, `get_product`, `list_suppliers`, `create_supplier`, `open_reorder_form`, `create_purchase_order`, `list_purchase_orders`, `get_purchase_order`, `approve_purchase_order`, `receive_stock`, `cancel_purchase_order`, `adjust_stock`, `list_stock_movements`, `get_inventory_kpis`, PO draft tools, and company management tools. All sales-domain code was omitted.
2. **Sign-in, many companies (`src/auth.ts`):** Better Auth + D1 + `organization` plugin with native Web Crypto `PBKDF2-SHA256` hashing (stays well under Cloudflare Free 10 ms CPU cap), supporting `owner` / `admin` / `manager` vs `member` / `staff`.
3. **Tenant isolation (`src/tenant.ts`, `src/tenantRouter.ts`):** Forced Postgres RLS on all 7 tables under least-privilege `app_runtime_step21` (`rolsuper=false`, `rolbypassrls=false`), strict `org:<orgId>:...` keys/DO names, and zero caller `orgId`/`userId` inputs.
4. **3NF Business Data (`db/migrations/001_inventory_schema.sql`):** `tenants`, `company_settings`, `suppliers`, `products`, `stock_movements`, `purchase_orders`, `purchase_order_items` (PO totals calculated from line items rather than stored denormalized columns).
5. **4 Intent-Driven Chat Widgets (`widgets/`):** `StockTable`, `ReorderForm`, `PurchaseOrderCard`, and `InventoryKpis` with host theming, CSP lock (`connectDomains: []`, `resourceDomains: []`), and text fallbacks.
6. **Security (`SECURITY.md`, `src/security.ts`):** Token issuer/audience validation, dual OAuth scope + D1 role checks, HMAC-sealed `requestState` confirmations on `cancel_purchase_order`, negative `adjust_stock`, and `remove_member`, plus `sanitizeUntrustedText` injection guards on notes.
7. **Proven & Observable:** `scripts/check-architecture.sh`, `src/observability.ts` structured JSON spans/audit logs, unit + tenancy + security tests, and 25-prompt evaluation ([evals/prompts.json](evals/prompts.json)).
8. **Production & CI/CD:** Live Worker deployment on Cloudflare Account #2 (`$0` Free tier) + `.github/workflows/step-21-tests.yml`.
9. **Pricing & Costs:** `$149/month` per warehouse workspace + `$499` onboarding (`$0/mo` pilot infra on Cloudflare/Neon Free tiers; ~`$1.50–$3.00/tenant/mo` at paid scale).

### Chosen Extras (2) — Justification & Fallback

| Extra Chosen | Client Need | Why Simpler Fails | Running Cost (`$0` / Paid Scale) | Fallback Notes |
| --- | --- | --- | --- | --- |
| **1. `UserState` Durable Object** (`PO drafts` + `rate limit`) | Floor staff build multi-item supplier reorders over multiple chat messages during warehouse walks and need abuse protection. | Workers KV has 60s eventual consistency so rapid sequential edits can clobber items, and Worker memory resets per request. | **`$0`** within Cloudflare DO SQLite free allowance (`$0.15/M` requests + storage beyond free tier). | Standard `create_purchase_order` always works directly in one call if draft tools aren't used. |
| **2. `Workers KV`** (`settings` & `suppliers` cache) | Frequent read lookups of approved supplier lists and company PO approval thresholds during chat turns shouldn't repeatedly hit Postgres. | Querying Neon on every `open_reorder_form` or `get_company_settings` adds avoidable DB round-trips; thresholds change rarely. | **`$0`** within Free tier (`100k` reads/day); invalidated immediately on `update_company_settings` / `create_supplier`. | Automatically falls back to Neon Postgres on cache miss or expiration (`60s` TTL). |

### Omitted Extras (1-Line Rationale Each)
- **Resources & Prompts (Step 3):** Superseded by dynamic tool lookups (`list_suppliers`, `list_stock`) without static catalog duplication.
- **Company SSO (Step 4 `@better-auth/sso`):** SMB distributor pilot uses Better Auth email/password without SAML/OIDC IdP requirements.
- **Enterprise Dedicated Neon DB (Step 7):** Small 180-SKU SMB pilot requires no dedicated single-tenant Postgres cluster beyond shared forced-RLS.
- **Semantic Search (`pgvector`, Step 8):** Structured SKU codes, product names, and low-stock thresholds answer via relational SQL rather than document embeddings.
- **Skills over MCP (Step 10):** Warehouse workflows are cleanly driven directly through explicit tools and the 4 widgets across Claude and ChatGPT.
- **Queues (Step 12):** Pilot SKU catalog (~180 items) does not require asynchronous CSV import pipelines at launch (deferred to Phase 2).
- **Workflows, Tasks & Events (Steps 13–15):** Standard PO create -> approve -> receive actions complete synchronously without multi-day waiting or webhook push buses.
- **Self-Serve Billing & Directory Listing (Step 20):** Sold B2B directly on invoice to warehouse clients rather than public self-serve checkout or app marketplaces.

---

## 2. Provisioned `$0` Free Resources & Verification Summary

| Resource | Configuration (Account #2: `575683a94153bcc42c7c5b28455ad430`) | Cost |
| --- | --- | --- |
| Worker & DO | `learn-mcp-step-21`, `compatibility_date: "2026-12-12"`, `UserState` DO | **$0** |
| D1 Auth DB | `learn-mcp-step-21-auth` (`bd05c40d-9611-4d19-a12f-f4fd885752fb`, slot 8/10 Free, 15 tables migrated) | **$0** |
| KV Namespace | `learn-mcp-step-21-notes` (`290040125af94141a64cdd3c6f5bd65f`) | **$0** |
| Neon Free DB | `step21_inventory` in `learn-mcp-phase2`, role `app_runtime_step21` (`rolsuper=false, rolbypassrls=false`, `7/7` forced RLS tables) | **$0** |

### Checks & Live Tests Run
- `bash scripts/check-architecture.sh`: **PASS** (`0` violations across all 6 architecture checks).
- `npm run typecheck`: **PASS** (`wrangler types`, `tsc`, and `tsconfig.widgets.json`).
- `npm run test:tenancy`: **PASS — `3/3` files, `6/6` tests** (`inventory-and-isolation.test.ts` `2/2`, `security.test.ts` `2/2`, `observability.test.ts` `2/2`).
- `npm run evals`: **PASS** (`25` prompts validated in `$0` zero-cost mode covering all 4 widgets).
- `npx wrangler deploy --dry-run --outdir dist`: **PASS** (`6345.74 KiB / gzip: 1308.78 KiB`).
- Local `workerd` Vitest (`vitest.config.mts`): Blocked locally on Windows by native `#0xc0000005` runtime crash; handled via `.github/workflows/step-21-tests.yml` (`ubuntu-latest`) and live deployed verification.
- **Live `/mcp` End-to-End Test:** Verified `/sign-in` (`200`), PRM (`200`), unauth `/mcp` (`401`), `23` tools, `4` widgets, `list_stock` (`4` SKUs, `2` low stock), `get_inventory_kpis` (`$870.50`), `list_suppliers` (`kv-cache`), `UserState` DO PO draft -> `submit_po_draft` (`PO-20261212-695993`), and strict Alpha/Beta isolation (`BETA-LOCK-9` hidden from Alpha).
- **Live Browser Client Proofs:**
  - **Claude Free:** [claude.png](claude.png), [claude-kpis.png](claude-kpis.png), [claude-po-and-tools.png](claude-po-and-tools.png) — verified `InventoryKpis`, `StockTable`, `ReorderForm`, and `PurchaseOrderCard` (`PO-20261212-695993`) plus `list_suppliers`, `view_po_draft`, `get_company_settings`.
  - **ChatGPT Free:** [chatgpt.png](chatgpt.png), [chatgpt-kpis.png](chatgpt-kpis.png), [chatgpt-stock.png](chatgpt-stock.png), [chatgpt-po.png](chatgpt-po.png) — verified all 4 widgets rendering live data cleanly (`ReorderForm`, `InventoryKpis`, `StockTable`, `PurchaseOrderCard`). *(Known electron webview note: cross-origin widget iframes showed a partial dark compositor overlay in the upper-left corner inside screenshots, while controls and structured responses remained clear.)*

---

## 3. Setup, Release/Rollback Checklist & 3-Minute Demo Script

- **New Client Setup:** Create org in Better Auth (`organization/create`), run Neon seed for initial `suppliers`/`products`/`company_settings`, share `https://learn-mcp-step-21.syedarohaba.workers.dev/mcp` to connect in Claude / ChatGPT OAuth.
- **Release & Rollback Checklist:** Pre-deploy run `check:arch && typecheck && test:tenancy && evals`; deploy Worker; verify PRM + unauth `401` + live smoke call; roll back immediately with `npx wrangler rollback` if health checks fail.
- **3-Minute Demo Script:**
  1. *(0:00–0:45)* Manager asks Claude/ChatGPT for warehouse valuation -> `InventoryKpis` displays `$870.50`, `2` low-stock alerts, and open PO pipeline.
  2. *(0:45–1:30)* Staff asks for low-stock SKUs -> `StockTable` highlights `PKG-TAPE-48` (9/15) & `FST-BOLT-M8` (6/12); click Reorder -> `ReorderForm` pre-fills supplier and quantity.
  3. *(1:30–2:15)* Staff drafts & submits a PO via `UserState` DO -> `PurchaseOrderCard` renders live line items (`pending_approval` if over threshold); manager approves or receives delivery, updating `on_hand_qty` & `stock_movements`.
  4. *(2:15–3:00)* Show `remove_member` / negative `adjust_stock` `"WRITEOFF"` confirmation gate + Beta tenant seeing only its own `BETA-LOCK-9` SKU.

---

## 4. Service Positioning & Submission Placeholders

- **First Service to Sell (*Sell the work, not the software*):** I would first package and sell an **AI-Native Warehouse Replenishment & PO Approval Desk** to small and mid-sized regional distributors (10–30 staff using spreadsheets and chat) for **`\$149/month` per warehouse workspace + `\$499` one-time setup**—delivering low-stock alerts, supplier reorders, manager threshold approvals, and audit trails directly inside the chat tools they already open every day, rather than selling raw SaaS seats alone.
- **Demo Video Link:** *Pending user recording (<= 3 minutes)*
- **Project Defence Link:** *Pending user recording (<= 10 minutes)*
- **Practice Questions:** `Practice: Pending learner self-test`

### Learner Reflection

- **What I learned:** Designing a capstone from a client brief forced me to choose strictly the simplest architecture that satisfies real distributor pain points—combining a clean 3NF forced-RLS schema, 4 intent-driven MCP App widgets, and only the 2 extras (`UserState` DO PO drafts/rate limits and `Workers KV` settings/supplier cache) with clear fallbacks.
- **Challenges faced:** `node-postgres` (`pg`) returns PostgreSQL `BIGINT` identity columns as strings, which triggered a live Zod `z.number()` mismatch during initial live verification until normalized to numbers, and Windows Electron compositor overlays partially masked upper-left regions of cross-origin widget iframes during screenshot capture.
- **What I will learn next:** Next, I will complete Steps 22–24 to map my fork against the CCDV-F/PCDV-F Connector Exam objectives, diagnose planted fault drills without AI, and pass the timed practice readiness gate.
