# Architecture Boundaries — Stockroom MCP Server (`learn-mcp-step-17`)

Because coding agents generate and edit most changes across this server, these explicit architectural rules govern where sensitive operations live. Every rule is enforced by [`scripts/check-architecture.sh`](scripts/check-architecture.sh) on every pull request and CI run.

> **Governance rule:** An agent may propose a change to a rule in this document, but never change both a rule and the application code it governs in the same commit.

---

## Rule 1 — Single Database Driver & Transaction Boundary (`src/tenantRouter.ts`)
- **Only `src/tenantRouter.ts`** (and offline migration/CLI scripts under `scripts/`) may import `"pg"`, construct a database client, open a SQL transaction (`BEGIN`), or invoke `set_config('app.current_org_id', ...)`.
- **Forbidden everywhere else (`src/*.ts`, `widgets/**`):** No MCP tool, resource, prompt, skill, queue consumer, or React widget may import `"pg"` directly or issue bare `set_config` calls outside `src/tenantRouter.ts`.
- *(Note: `src/events.ts` previously imported `type { Client } from "pg"` solely for TypeScript typing; Step 17 routes all `TenantDbClient` types through `src/tenantRouter.ts` so zero other `src/` modules import `"pg"` at all.)*

## Rule 2 — Single Tenant Key & Durable Object Naming Boundary (`src/tenant.ts`)
- **Only `src/tenant.ts`** may construct tenant-partitioned KV keys (`tenantKey`) or Durable Object object names (`tenantObjectName`).
- Other modules must call `tenantKey(...)` and `tenantObjectName(...)` rather than hand-rolling `org:...` format strings, guaranteeing segment validation against `:` and whitespace delimiter injection.

## Rule 3 — Single Secrets & Token Entry Boundary (`src/index.ts`, `src/auth.ts`, `src/security.ts`)
- Secret environment variables (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, `SHARED_DATABASE_URL`, `ENTERPRISE_DATABASE_URL`) are resolved only at the auth/HTTP/routing/codec boundaries (`src/index.ts`, `src/auth.ts`, `src/security.ts`, `src/tenantRouter.ts`).
- Application tools (`src/sales.ts`, `src/notes.ts`, `src/drafts.ts`, `src/imports.ts`, `src/policies.ts`, `src/reports.ts`, `src/tasks.ts`, `src/events.ts`, `src/company.ts`) and React UI widgets (`widgets/**`) never access raw secrets or bearer tokens.

## Rule 4 — No Caller-Asserted Identity in MCP Tool Schemas
- No `inputSchema` for any MCP tool in `src/*.ts` may accept `orgId`, `org_id`, `userId`, or `user_id` as authority parameters.
- All tenant and actor identity (`{ orgId, userId, role, tier }`) is derived exclusively from the verified OAuth token + live D1 `member` lookup inside `resolveTenantContext()`.

## Rule 5 — Standard MCP Apps Widgets Only (No HTML Injection / Vendor Lock-In)
- Widgets under `widgets/**` must use React + standard `@modelcontextprotocol/ext-apps` hooks only (`useApp`, `useDocumentTheme`, `useHostStyleVariables`).
- `dangerouslySetInnerHTML`, `eval`, `new Function`, and ChatGPT-only `window.openai` APIs are forbidden in `widgets/**` and `src/**`.

## Rule 6 — Dependency Direction Between Folders
- `widgets/` must remain UI-only and never import from `src/` (only shared widget code under `widgets/shared/`).
- Core platform modules (`src/tenant.ts`, `src/tenantRouter.ts`, `src/security.ts`, `src/observability.ts`) never import MCP tool handlers (`src/sales.ts`, `src/orders`, `src/company.ts`, etc.), preventing circular dependencies.
