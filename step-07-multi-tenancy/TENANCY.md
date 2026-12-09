# Multi-Tenancy Architecture Decision (`TENANCY.md`)

## 1. Isolation Model Comparison

Stockroom serves both many small distributors on a shared plan and large enterprise retailers requiring dedicated isolation and compliance. Below is the comparison of the three PostgreSQL / Neon multi-tenancy models:

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Database / Neon Project per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation** | Logical isolation enforced by PostgreSQL `ENABLE` + `FORCE ROW LEVEL SECURITY` and per-transaction `set_config('app.current_org_id', $1, true)` under a `NOBYPASSRLS` role (`app_runtime`). | Namespace isolation per schema (`tenant_a.orders`), still sharing one database instance, connection pool, and catalog. | Physical database-level (and compute/branch-level) isolation via dedicated Neon database and dedicated Hyperdrive config (`HYPERDRIVE_ENTERPRISE`). |
| **Cost** | Lowest: many companies share one Neon compute/branch and one Hyperdrive pool; fits free/starter tiers easily. | Moderate: one Postgres instance, but schema catalog bloat and per-schema memory overhead grow quickly at hundreds of tenants. | Highest: dedicated Neon compute/branch and a separate Hyperdrive config per enterprise tenant. |
| **Migrations** | Single migration pass (`001`..`004`) updates all shared tenants atomically. | Must loop DDL across every tenant schema; failed mid-run leaves schemas out of sync. | `scripts/migrate-tenants.cjs` applies the same numbered migrations across shared + every enterprise database so schemas never drift. |
| **Noisy Neighbours** | Shared IOPS/CPU; mitigated with per-company limits/pagination, or by promoting heavy tenants to `enterprise`. | Still shares CPU/IOPS and buffer cache with every other schema on the database. | Fully isolated compute and pool; an enterprise tenant's workload cannot slow shared-tier customers. |
| **Backups & Restore** | Point-in-time restore affects the whole shared database; per-company restore requires selective logical export/import. | Logical `pg_dump --schema` per tenant, though PITR is still database-wide. | Independent Neon branch/database backup and point-in-time restore per enterprise customer. |
| **Compliance** | Strong when combined with forced RLS, `NOBYPASSRLS`, Hyperdrive caching off, and uniform errors; some enterprise contracts still mandate separate databases. | Harder to audit than a separate database; shared catalog metadata can raise compliance objections. | Meets strict contractual, residency, and audit requirements for enterprise customers. |

---

## 2. Architectural Decision

**Chosen Hybrid Model:**
1. **Default (`shared` tier):** All standard Stockroom distributors share the Neon database (`HYPERDRIVE` binding) with composite `(org_id, ...)` keys, `ENABLE` + `FORCE ROW LEVEL SECURITY` on all business tables (`categories`, `customers`, `products`, `orders`, `order_items`, `tenants`, `company_settings`), and `app_runtime` (`NOBYPASSRLS`, `NOSUPERUSER`, no `TRUNCATE`).
2. **Enterprise (`enterprise` tier):** Large customers receive a dedicated Neon database reached via `HYPERDRIVE_ENTERPRISE`, configured per company in `tenants` / `TENANT_ROUTING`. Both tiers run identical migrations via `npm run migrate:tenants` and identical tool code behind `src/tenantRouter.ts`.

---

## 3. Data-Touch & Tenant Context Inventory

Every request resolves `{ orgId, userId, role, tier, dbBinding }` **once** at the start of the MCP call via `resolveTenantContext()` in `src/tenant.ts`. Neither `org_id` nor `user_id` is ever accepted as tool/resource/prompt input.

| Surface | Tenant Scoping Mechanism |
| --- | --- |
| **OAuth & Membership (`src/auth.ts`, `src/tenant.ts`)** | `userId` comes only from verified Better Auth OAuth claims; `resolveTenantContext` queries D1 `organization JOIN member` on every request so removed or demoted users lose access on the very next call. |
| **Sales Tools (`src/sales.ts`)** | `describe_schema`, `answer_business_question`, `list_orders`, `get_sales_summary`, `create_order` all call `withTenantDb(ctx, ...)` / `queryTenant(ctx, ...)` through `src/tenantRouter.ts`, which binds `set_config('app.current_org_id', ctx.orgId, true)` inside a `BEGIN`/`COMMIT` transaction. |
| **Tenant Router (`src/tenantRouter.ts`)** | Routes `ctx.tier === "enterprise"` to `HYPERDRIVE_ENTERPRISE` and `ctx.tier === "shared"` to `HYPERDRIVE` (failing closed if an enterprise binding is missing). Tool handlers never inspect or know which tier they use. |
| **Company Tools (`src/company.ts`)** | `list_my_companies` lists memberships for `ctx.userId` (instructing the user to reconnect to switch companies—no `switch_company` tool). `get_company_settings`, `update_company_settings`, `invite_member`, and `remove_member` enforce `ctx.role` (`owner`/`admin` required for writes) against D1/Neon. |
| **KV Keys (`NOTES` binding)** | Notes use `tenantKey(ctx, "note", id)` (`org:<orgId>:note:<id>`). Company settings cache uses `tenantKey(ctx, "settings")` (`org:<orgId>:settings`) and is invalidated on `update_company_settings`. |
| **Resources & Prompts (`src/index.ts`)** | `note://{id}` resource lists and reads strictly under `tenantKey(ctx, "note", ...)` prefix; `summarize_notes` prompt passes instructions without cross-tenant data. |
| **Future Background Work (`TenantEnvelope`)** | `TenantEnvelope` (`{ orgId, userId, requestId }`) and `tenantObjectName(ctx)` (`org:<orgId>:user:<userId>`) provide standardized tenant-scoped envelopes/names for steps 11–15. |
| **Logs & Errors** | Errors use uniform `"not found"` messages (`Customer not found.`, `Product not found.`, `Note not found.`) and `403`-style admin refusal messages without leaking row contents or other companies' existence. |

---

## 4. Invitation & Email Verification Limit

This server sends **no outbound email**. `invite_member` writes a pending record to D1's `invitation` table scoped to `ctx.orgId` and returns an `/accept-invite?id=<invitationId>` path. On `/accept-invite`, the server requires an authenticated session whose **`emailVerified` is true** and whose signed-in `user.email` matches `invitation.email` (case-insensitive) before adding the user to `member`.

---

## 5. Cross-Tenant Test Suite Results (`test/tenancy/`)

Executed `npm run test:tenancy` (`vitest run --config vitest.tenancy.config.mts`): **9/9 tests passed** in [test/tenancy/cross-tenant.test.ts](test/tenancy/cross-tenant.test.ts).

Verified negative and isolation checks:
- `tenantKey`, `tenantObjectName`, and `createTenantEnvelope` reject delimiter/empty segments and scope KV/DO names to `org:<orgId>`.
- Switching to an unauthorized company (`user-alice` token naming `org-ent-b`) is rejected (`Access denied`).
- Removing a member (`remove_member` on `amir@alpha.test`) causes their next tool call (`list_orders`) to fail closed immediately (`403`).
- Demoting an admin (`user-amir` from `admin` to `member`) causes subsequent admin tool calls (`update_company_settings`, `invite_member`) to fail with `403 Forbidden`.
- All registered tools (`notes`, `sales`, `company`) expose zero `org_id`/`orgId`/`user_id`/`userId` input parameters.
- `tenantRouter` routes `org-shared-a` to `HYPERDRIVE` and `org-ent-b` to `HYPERDRIVE_ENTERPRISE` transparently; shared neighbor `org-shared-c` on the same shared database and `org-ent-b` on the dedicated database are both isolated.
- Cross-tenant `create_order` returns uniform `"Customer not found."`; KV notes, `note://<id>` resource reads, and KV `org:<orgId>:settings` caches stay isolated across companies.
- Planted-bug simulation (a query omitting `WHERE org_id`) still returns zero cross-tenant rows under forced RLS, and static boundary tests confirm tools never import `pg` `Client` directly and `004_tenants_and_settings.sql` enables and forces RLS on `tenants` and `company_settings`.
