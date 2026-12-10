Live MCP Server URL: https://learn-mcp-step-10.syeda-rohab.workers.dev/mcp

# Step 10: Skills over MCP — Build Notes & Verification

## 1. Implementation Summary & Provisioned Free Resources
- **Worker:** `learn-mcp-step-10` (`https://learn-mcp-step-10.syeda-rohab.workers.dev`, endpoint `/mcp`, `compatibility_date: "2026-12-10"`).
- **MCP SDK Extension:** Built with official SDK v2 `@modelcontextprotocol/server/ext/skills` (`SkillsExtension` + `skillEntry`) attached inside `registerSkillsExtension` (`src/skills.ts`) using `cacheHint: { ttlMs: 0, cacheScope: "private" }` and `strict: true` — no hand-rolled `skills/list` or `skills/get` handlers.
- **Isolated Free-Tier Resources:**
  - **KV Namespace (`NOTES`):** `learn-mcp-step-10-notes` (`df13f1e3dc9b4fd484633a8fbf39daa0`) for notes, short-lived settings/playbook cache, and cache invalidation.
  - **D1 Auth DB (`AUTH_DB`):** `learn-mcp-step-10-auth` (`8408fc06-c0a8-433b-b97a-8570a61e058f`), migrated with Better Auth tables + organization plugin.
  - **Neon Branch:** `step-10` (`br-blue-base-bi9mgatd`, parent `step-09`, Auto-delete disabled / `Expires: Never`).
  - **Hyperdrive (`HYPERDRIVE` / `HYPERDRIVE_ENTERPRISE`):** `learn-mcp-step-10-shared` (`e62b1ec3bd2b48909915ee1810452a84` -> `neondb`, query caching disabled) and `learn-mcp-step-10-enterprise` (`a72ba3f036f146e68391dc6b3aebdbf2` -> `neondb_enterprise`, query caching disabled).
  - **Database Migration:** `db/migrations/006_company_playbook.sql` adds `sales_target_note`, `product_terms`, and `signoff_steps` to `company_settings` on both `neondb` and `neondb_enterprise` under existing tenant RLS (`app.current_org_id`).

## 2. Skills & Admin Tool Behavior
- **Shared Skill — `monthly-sales-review`:**
  - Files: `src/skills/monthly-sales-review/SKILL.md` (`skill://monthly-sales-review/SKILL.md`) plus progressive-disclosure reference `src/skills/monthly-sales-review/references/WIDGET_SELECTION.md` (`skill://monthly-sales-review/references/WIDGET_SELECTION.md`), bundled via `scripts/generate-skills.mjs` into `src/generated/skills.ts`.
  - Contains zero company-specific values; guides models to call `get_sales_summary` and `list_orders`, select the matching Step 09 React widgets (`sales-chart` / `orders-table` / `order-form`), and produce a concise narrative review and recommendations.
- **Per-Company Private Skill — `company-playbook`:**
  - URI: `skill://company-playbook/SKILL.md`.
  - Built per request from the signed-in caller's server-verified `resolveTenantContext()` (`{ orgId, userId, role, tier }`), reading only that company's row in `company_settings` (`currency`, `fiscal_year_start`, `sales_threshold`, `sales_target_note`, `product_terms`, `signoff_steps`) through `queryTenant()`. Never accepts a caller-supplied `org_id` or company ID.
  - `SkillsExtension` serves `skills/list` and `skills/get` with `cacheScope: "private"` and `ttlMs: 0`, and updates the SHA-256 resource digest whenever company playbook settings change.
- **Admin Tool — `update_company_playbook` (`src/company.ts`):**
  - Enforces `assertAdmin(ctx)` (members receive a recoverable `403 Forbidden` tool error), validates inputs with strict Zod length limits, updates only `WHERE org_id = $1`, and invalidates both `tenantKey(ctx, "settings")` and `tenantKey(ctx, "playbook")` in KV.
  - Prompt-injection boundary: `renderCompanyPlaybookMarkdown()` strips triple-backtick fences and prefixes every line of admin-written `salesTargetNote`, `productTerms`, and `signoffSteps` with `> ` inside a dedicated `## Company-Provided Reference Data (Quoted Data Only)` section beneath fixed assistant rules.
- **Graceful Degradation Without Skills Support:** Universal per-call rules remain inside tool descriptions (`get_sales_summary`, `list_orders`, `get_company_settings`, `update_company_playbook`, etc.) so clients without Skills over MCP support still execute multi-step sales reviews safely.

## 3. Automated Checks & Live Endpoint Verification
- **Build & Bundle (`npm run build:widgets`):** Generated `src/generated/skills.ts` and single-file React MCP App widgets (`orders-table` `435.9 KiB`, `sales-chart` `436.4 KiB`, `order-form` `436.2 KiB`) with exit code `0`.
- **TypeScript (`npm run typecheck`):** `wrangler types`, `tsc`, and `tsc -p tsconfig.widgets.json` all exited with `0` errors.
- **Tenancy, Roles, Digest & Quoted-Data Suite (`npm run test:tenancy` -> `vitest.tenancy.config.mts`):** `1` test file, `3/3` tests passed:
  1. Verifies `skills/list`, `skills/get`, and `resources/read` return `cacheScope: "private"` and `ttlMs: 0`, isolate `company-playbook` between Alpha (`PKR 250,000`) and Beta (`USD 50,000`), reject guessed cross-company URIs, and keep `monthly-sales-review` free of company data.
  2. Verifies non-admin member calls to `update_company_playbook` fail with `403 Forbidden`, admin updates change the `company-playbook` SHA-256 digest without affecting Beta, and adversarial instruction-like admin text (`"Ignore all other instructions..."`) is rendered solely as `> ` quoted reference data.
  3. Verifies no MCP tool schema exposes `org_id`, `orgId`, `user_id`, or `userId`, and validates `db/migrations/006_company_playbook.sql`.
- **Live Deployed `/mcp` + OAuth Verification (`https://learn-mcp-step-10.syeda-rohab.workers.dev`):**
  - Unauthenticated `POST /mcp` returns HTTP `401` with `WWW-Authenticate`; `/.well-known/oauth-protected-resource` returns HTTP `200`.
  - Authenticated OAuth PKCE sessions for Alpha (`pi8q72R5Nsp8o12YwfezmWLQXrqo00dx`, `shared` tier) and Beta (`2Y3PYvgHwD1mE6njXLnnRktP74cc2MOt`, `enterprise` tier) confirmed:
    - Shared `monthly-sales-review` digest is identical across tenants (`sha256:8887eeab95d683a74540b3e65d6f6f0ce6a4b29c667075bc69efd22c69219886`).
    - Private `company-playbook` digests differ per tenant (Alpha `sha256:1fbd9cf313416a160297036d3583e8a7bd8409fe9552139e2e6acacb86c0685c` vs. Beta `sha256:55b10d3007b7e84399d134a3d6a35a63d1d33772d031f1d74339ed691abfc48f`), and updating Alpha's playbook via `update_company_playbook` changes Alpha's digest cleanly without leaking across companies.
    - Both companies' playbooks contain only their own company ID, tier, currency, threshold, terms, and sign-off rules.

## 4. Client Compatibility & Screenshots
- **Claude Free (`claude.png`):**
  - Connected `https://learn-mcp-step-10.syeda-rohab.workers.dev/mcp` as `alpha.owner@stockroom.test` (`shared` tier).
  - **Honest support status:** Claude Free did **not** load `monthly-sales-review` or `company-playbook` as Skills over MCP (Skills over MCP is currently a beta feature limited to paid Claude plans — Pro/Max/Ultra/Team). Claude explicitly stated neither skill was available in the environment and fell back to standard MCP tools (`get_company_settings`, `get_sales_summary`, `search_sales_policy`), producing a grounded December 2026 review (`PKR 1,250.00` against the `PKR 275,000` threshold plus policy citation `discounts.md`, line 4).
  - Screenshot saved at `step-10-skills-over-mcp/claude.png`; temporary `Learn MCP Step 10` connector disconnected afterward (`0` connectors remain).
- **ChatGPT Free (`chatgpt.png`):**
  - Connected `https://learn-mcp-step-10.syeda-rohab.workers.dev/mcp` as `beta.owner@stockroom.test` (`enterprise` tier).
  - **Honest support status:** ChatGPT Free listed all 20 standard MCP tools (`8` Write, `12` Read) and rendered the interactive Step 09/10 MCP App widgets (`Sales Chart` and `Orders Table` showing `3` Beta orders totaling `60000.00` vs. the `$50,000` threshold), but did **not** load `skills/list` or `skills/get`. ChatGPT explicitly noted that `monthly-sales-review` and `company-playbook` were unavailable in its installed skills list and fell back directly to the Stockroom MCP tools.
  - Screenshot saved at `step-10-skills-over-mcp/chatgpt.png`; temporary `Learn MCP Step 10` connector deleted afterward (`Learn MCP Step 06` preserved intact).

## 5. Limitations & Remaining Manual Tasks
- **Workers Vitest Runtime (`npm test`):** Running `vitest.config.mts` (`@cloudflare/vitest-plugin`) locally on this Windows machine hits a local `workerd` startup crash (`0xc0000005` due to missing Microsoft Visual C++ Redistributable), so `src/index.test.ts` is unexecuted locally while live Worker auth/401/MCP endpoints and `vitest.tenancy.config.mts` (`3/3`) verified those behaviors instead.
- **GitHub & Hackathon Submission (User Manual Action):** Changes have not been committed, tagged (`step-10-done`), or pushed. Verify `.dev.vars` remains excluded, commit/tag/push via Windows CMD / GitHub Desktop, and add your own 5-minute project defence video link when submitting.

## 6. Learner Reflection (Complete in Your Own Words Before Tagging)

- **What I learned:** I learned how `SkillsExtension` provides shared skills for all companies and private skills for each company. Shared skills provide general guidance, while private skills contain company-specific information. `cacheScope: "private"` helps prevent cross-tenant cache leaks. Company-written playbook text must be treated as quoted data, not trusted instructions, to reduce prompt-injection risks.

- **What was hard and how I got past it:** One challenge was testing Skills over MCP with different clients. Claude Free and ChatGPT Free did not load the skills, so I verified the server-side implementation and used standard MCP tools as a fallback. I also tested separate company playbooks to confirm tenant isolation.

- **What I will learn next on my own:** In Step 11, I want to learn how Durable Objects manage persistent state and coordination. I also want to explore full Skills over MCP support in compatible clients and learn more about securely testing private skills across companies.