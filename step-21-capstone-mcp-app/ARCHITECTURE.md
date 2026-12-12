# Architecture Boundaries — Stockroom Inventory Capstone (Step 21)

Enforced mechanically by `scripts/check-architecture.sh` on every test/CI run.

| Boundary Rule | Invariant |
| --- | --- |
| **Rule 1: Single DB Driver & Tenant GUC** | Only `src/tenantRouter.ts` imports `"pg"` or calls `set_config('app.current_org_id', ...)`. No tool opens raw Postgres connections. |
| **Rule 2: Tenant Key Boundary** | Widgets (`widgets/**`) never build KV keys (`tenantKey`), DO IDs (`idFromName`), or tenant names (`tenantObjectName`). |
| **Rule 3: Secrets Boundary** | Only `src/index.ts`, `src/auth.ts`, `src/security.ts`, and `src/tenantRouter.ts` read secret env properties directly. |
| **Rule 4: Zero Caller Identity Input** | No MCP tool `inputSchema` accepts caller-supplied `orgId`, `org_id`, `userId`, or `user_id`. Identity resolves strictly via `resolveTenantContext()`. |
| **Rule 5/6: Safe Widget Sandbox** | Widgets never use `dangerouslySetInnerHTML`, `eval`, `window.openai`, or external network `connectDomains`/`resourceDomains`. |
