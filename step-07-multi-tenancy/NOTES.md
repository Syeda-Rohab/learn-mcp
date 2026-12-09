Live MCP Server URL: https://learn-mcp-step-07.syeda-rohab.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

## Architecture & Provisioned Resources (Free Plans Only)
- **Cloudflare Worker:** `learn-mcp-step-07` (`Version ID: db2c0833-99b7-42b1-a951-a0674cf50041`)
- **D1 Auth Database:** `learn-mcp-step-07-auth` (`7562d481-7bb0-4846-9cb6-396f0ca83472`, 16 Better Auth + organization + OAuth tables migrated via `/migrate`)
- **Workers KV:** `learn-mcp-step-07-notes` (`8cd2935e06b54f1999daf28d66a65899`), storing tenant-scoped notes (`org:<orgId>:note:<id>`), tier cache (`org:<orgId>:tier`), and company settings cache (`org:<orgId>:settings`)
- **Neon Branch:** `step-07` (`br-lucky-union-biz0vkum`, parent `step-06`, Auto-delete disabled / `Never expires`)
  - Shared database `neondb` via Hyperdrive `learn-mcp-step-07-shared` (`8982c8c83b054c08aa2691e5e5c446b9`, caching disabled)
  - Enterprise database `neondb_enterprise` via Hyperdrive `learn-mcp-step-07-enterprise` (`faf36102ac244b9da1931b1c67afba35`, caching disabled)
  - Migrations `001`–`004` verified on both `neondb` and `neondb_enterprise`; `app_runtime` (`NOBYPASSRLS`) enforced with forced RLS on all 7 business/tenant tables.
- **Decision Record:** See [TENANCY.md](TENANCY.md) for the isolation-model comparison, hybrid decision, data-touch inventory, and `/accept-invite` email-verification limit.

## End-to-End Verification Status
- **TypeScript (`tsc --noEmit`):** passed (0 errors).
- **Cross-tenant suite (`npm run test:tenancy`):** **9/9 tests passed** in [test/tenancy/cross-tenant.test.ts](test/tenancy/cross-tenant.test.ts).
- **Live OAuth + MCP end-to-end checks (`https://learn-mcp-step-07.syeda-rohab.workers.dev`):**
  - Multi-company OAuth PKCE + `/select-org` reconnect switching verified (`Alpha Owner's Company` `shared` → `Beta Enterprise's Company` `enterprise`, `org_id` stamped in JWT).
  - Shared (`ORD-SHARED-A1`) vs enterprise (`ORD-ENT-B1`) order isolation and `create_order` verified on both Hyperdrives.
  - Cross-tenant `create_order` (`Beta` → `Alpha` IDs) refused with `Customer not found.`; cross-tenant `get_note` refused with `Note not found.`.
  - Admin vs member permissions verified (`update_company_settings` succeeded for `owner`, refused with `403 Forbidden` for `member`).
  - `remove_member` live revocation verified: removed member's still-valid token failed on its very next call (`Access denied: user is not an active member of this company.`).
- **ChatGPT Free (`chatgpt.com`):** Connected `Learn MCP Step 07` (`https://learn-mcp-step-07.syeda-rohab.workers.dev/mcp`) as `beta.owner@stockroom.test` (`enterprise` tier), verified `list_my_companies` (`Beta Enterprise's Company`), `list_orders` (`ORD-ENT-B1`), and cross-company `create_order` refusal (`Customer not found.`). Saved `chatgpt.png` showing `list_my_companies` (enterprise tier) and `list_orders` (the `Customer not found.` refusal ran right below in the same chat).
- **Claude Free (`claude.ai`):** Temporarily swapped the Free-plan custom connector slot to `Learn MCP Step 07` (`https://learn-mcp-step-07.syeda-rohab.workers.dev/mcp`), signed in as `alpha.owner@stockroom.test`, and selected `Alpha Owner's Company` (`shared` tier). Verified `list_my_companies`, `list_orders` (`ORD-SHARED-A1` only, no `ORD-ENT-B1`), and cross-tenant `create_order` (`customer_id: "1"`, `product_id: "1"`, `quantity: 1`) refused with `Error: Customer not found.`. Saved [claude.png](claude.png). After verification, disconnected and removed the temporary `Learn MCP Step 07` connectors from both Claude Free and ChatGPT Free so no Step 07 connector was left connected.
- **Optional Per-Company SSO (`@better-auth/sso`) & `workerd` local test (`npm test`):** Omitted / blocked locally by Windows Visual C++ Redistributable (`#0xc0000005`).

## Reflection
- **What I learned:** Resolving `{ orgId, userId, role, tier, dbBinding }` once per request from verified OAuth claims and D1 membership makes shared vs dedicated routing transparent to tools while revoking removed or demoted members on the very next call.
- **What was hard and how I got past it:** Wiring Better Auth's `postLogin` (`/select-org`) continuation without looping and routing multi-DB migrations safely without re-creating Step 06 tables; routing `/select-org` through `auth.handler('/api/auth/oauth2/continue')` and baselining pre-existing schemas solved both cleanly.
- **What I will learn next on my own:** How to pair tenant-scoped retrieval in Neon (`pgvector` + `bge-m3` embeddings) with forced row-level security and citation/abstention checks in Step 08.
