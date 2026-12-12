# Client Handover & Validation Brief — Stockroom Inventory

> **Simulation Notice:** The client discovery notes and acceptance session below are documented from a **simulated small-distributor role-play** (modelled on a 2-warehouse distributor profile, *Crescent Hardware Supply*, acting as the Stockroom pilot client persona) rather than an external live third-party company sign-off. All technical checks and deployed tool results reflect real verified execution against the deployed server.

---

## 1. 30-Minute Discovery Summary (Simulated Role-Play: Crescent Hardware Supply)

- **Profile:** 14 staff across 2 warehouses, ~180 active SKUs, 12 regular suppliers, ~40 purchase orders/month.
- **Current pain points:**
  1. Floor staff lose track of which SKUs fell below reorder point until a customer order fails.
  2. Creating restock POs takes copy-pasting between spreadsheets and WhatsApp supplier lists, often over multiple interruptions during receiving.
  3. Managers want POs over `\$2,500` held for explicit approval and want destructive stock write-offs/cancellations double-confirmed so staff cannot wipe inventory counts by mistake.
  4. Team members already spend their day inside **Claude** and **ChatGPT** and refused to learn another standalone admin dashboard.

---

## 2. One-Page Proposal — Scope & Explicit Omissions

### In Scope (Core + 2 Extras)
- **Multi-tenant Remote MCP Server (`learn-mcp-step-21`)** connected directly into Claude and ChatGPT via OAuth 2.1 + PKCE (`Better Auth` + D1).
- **3NF Warehouse Postgres Data Layer (`Neon`, forced RLS):** `suppliers`, `products`, `stock_movements`, `purchase_orders`, `purchase_order_items`, `company_settings`, `tenants`.
- **4 Intent-Driven Chat Widgets:** `StockTable`, `ReorderForm`, `PurchaseOrderCard`, and `InventoryKpis`.
- **Role-Based Governance:** Staff (`member`) can view stock, draft/create POs, and receive deliveries; Managers/Admins (`owner`/`admin`/`manager`) approve over-limit POs, add suppliers, adjust/write off stock, and manage team access. High-risk actions (`cancel_purchase_order`, negative `adjust_stock`, `remove_member`) require HMAC confirmation.
- **Extra 1 — `UserState` Durable Object:** Holds per-user multi-turn PO drafts (`add_to_po_draft` -> `submit_po_draft`, 24h TTL) and enforces `20 writes/min` rate limits.
- **Extra 2 — `Workers KV` Cache:** 60-second tenant-scoped cache for company settings (`org:<orgId>:settings`) and supplier lookups (`org:<orgId>:suppliers`).

### Explicitly Out of Scope (Kept Out for Simplicity & Cost)
- Self-serve Stripe billing & plan portals (sold directly on invoice to SMB warehouse clients; adds unnecessary webhook complexity for pilot).
- Dedicated Enterprise Neon DB tier, SSO SAML, pgvector RAG, Skills over MCP, Queues bulk CSV, Workflows, Tasks, and Events (client has 180 SKUs without policy RAG documents or asynchronous warehouse ERP webhooks).

---

## 3. Infrastructure Costs & Recommended Pricing

| Item | Provider Free Tier (`$0`) | Estimated Paid Scale Cost (1–20 Clients) |
| --- | --- | --- |
| **Compute, DO & KV** | Cloudflare Workers Free (`100k` req/day, D1 `5M` reads/day, KV `100k` reads/day, DO SQLite Free allowance) | Workers Paid base `\$5/mo` covers millions of requests across tenants |
| **Postgres Storage** | Neon Free (`0.5 GB` storage, `190` compute hrs/mo) — **\$0** | Neon Launch ~`\$19/mo` when scaling past `0.5 GB` |
| **Identity / Auth** | Better Auth + Cloudflare D1 (`\$0`) | Included in Workers + D1 (`\$0` until >5M rows) |
| **Total Infra Cost / Client** | **`\$0 / mo` during pilot** | **~`\$1.50 – \$3.00 / company / mo`** amortized across 10+ SMB tenants |

- **Proposed Client Price:** **`\$149/month` per warehouse workspace** (up to 15 staff seats, `\$499` one-time onboarding & SKU/supplier CSV import setup), delivering **>95% gross margin** on paid Cloudflare/Neon tiers while costing the business a fraction of legacy ERP licenses (~`\$500+/mo`).

---

## 4. Simulated Demo Feedback & 5 Client Acceptance Tests

*Role-play feedback after trying the live server:* Warehouse manager appreciated clicking directly from `StockTable` low-stock rows into `ReorderForm` and confirming high-value POs cleanly in `PurchaseOrderCard`. Requested adding a quick CSV export in Phase 2 once SKUs pass 500.

| # | Acceptance Criterion (Client Words) | Status | Verified Behavior |
| --- | --- | --- | --- |
| **1** | *"When I ask what's running low, show a clean table and highlight anything at or below reorder point."* | *(Pending final live demo screenshot/check — unit & live query ready)* | `list_stock` (`StockTable`) sorts low-stock SKUs first and highlights critical quantities. |
| **2** | *"Let staff add a couple items to a draft PO over two chat messages, and only convert it when they say submit."* | **Passed (automated DO tests; live verify next)** | `UserState` DO (`org:<orgId>:user:<userId>`) retains `add_to_po_draft` items across turns and clears on `submit_po_draft`. |
| **3** | *"If a floor worker creates a PO over \$2,500, hold it in `pending_approval` until a manager approves it."* | **Passed (cross-tenant & role tests)** | `create_purchase_order` checks `approvalRequiredOver` and sets `pending_approval` for non-managers; `approve_purchase_order` enforces `owner`/`admin`/`manager`. |
| **4** | *"Don't let someone cancel an open PO or write off negative stock without double-checking."* | **Passed (security tests)** | `cancel_purchase_order` (`"CANCEL"`) and negative `adjust_stock` (`"WRITEOFF"`) enforce HMAC-sealed `requestState` / two-call phrase confirmation. |
| **5** | *"Make sure another company signed in to the same server can never pull our suppliers or PO numbers."* | **Passed (cross-tenant & forced RLS tests)** | All 7 Neon tables enforce `app.current_org_id` RLS + `tenantKey`/`tenantObjectName` isolation. |
