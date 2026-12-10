Live MCP Server URL: https://learn-mcp-step-11.syeda-rohab.workers.dev/mcp

# Step 11: Per-User State with Durable Objects — Build Notes & Verification

## 1. Architecture & Durable Object Design
- **Worker:** `learn-mcp-step-11` (`https://learn-mcp-step-11.syeda-rohab.workers.dev`, endpoint `/mcp`, `compatibility_date: "2026-12-10"`).
- **Stateless MCP Handler + Stateful Durable Object:** The `/mcp` endpoint stays stateless using `createMcpHandler` (`legacy: "stateless"`), while per-user operational state lives in the `UserState` Durable Object (`src/userState.ts`, exported from `src/index.ts`). Unlike the legacy per-session `McpAgent` pattern, `UserState` stores application state behind verified `(orgId, userId)` identity (`org:<orgId>:user:<userId>` via `tenantObjectName`) rather than tying state to a transport session.
- **SQLite Free-Tier Durable Object Migration (`wrangler.jsonc`):**
  - Binding: `USER_STATE` -> class `UserState`
  - Migration: `tag: "v1"`, `new_sqlite_classes: ["UserState"]` (SQLite-backed Durable Object backend, which runs on Cloudflare Workers Free tier).
- **Isolated Free-Tier Resources:**
  - **KV Namespace (`NOTES`):** `learn-mcp-step-11-notes` (`64cc040c444046ac8b24dcc74e210ba5`)
  - **D1 Auth DB (`AUTH_DB`):** `learn-mcp-step-11-auth` (`102b22f4-b6f7-4d25-82ac-ee0d716c50ff`, slot `8/10` on Workers Free, migrated cleanly with all 15 Better Auth + organization tables)
  - **Neon Branch:** `step-11` (`br-billowing-grass-bieygzlp`, parent `step-10`, slot `10/10` on Neon Free, `Expires: Never` / Auto-delete disabled, pooler `ep-autumn-hall-bivb50fy-pooler.c-5.ap-southeast-1.aws.neon.tech`)
  - **Hyperdrive Limit Workaround (Free-Only):** Creating a new Hyperdrive config failed with Cloudflare API `[code: 2019]` because the Free account is already at `10/10` Hyperdrive configs across Steps 05–10 (`learn-mcp-neon` + Steps 06–10). To preserve Steps 05–10 untouched without upgrading billing, `src/tenantRouter.ts` supports optional `HYPERDRIVE` / `HYPERDRIVE_ENTERPRISE` bindings first and falls back cleanly to encrypted Worker secrets (`SHARED_DATABASE_URL`, `ENTERPRISE_DATABASE_URL`) pointing `app_runtime` (`NOBYPASSRLS`) directly to `neondb` and `neondb_enterprise` on branch `step-11` over TLS.
  - **Neon Migration (`db/migrations/007_order_draft_idempotency.sql`):** Applied cleanly across both `shared` (`neondb`) and `enterprise` (`neondb_enterprise`), adding `orders.draft_id TEXT` and unique index `orders_org_draft_id_idx (org_id, draft_id) WHERE draft_id IS NOT NULL`.

## 2. Draft Order Tools, Rate Limiting & 24-Hour Alarm Cleanup
- **Draft Tools (`src/drafts.ts`):**
  - `add_to_draft` (`readOnlyHint: false`): verifies `customer_id` and `product_id` belong to `ctx.orgId` in Neon under RLS, appends or increments items in `UserState`, sets/reschedules a 24-hour alarm (`DRAFT_TTL_MS`), and preserves a stable `draftId` UUID until cleared or submitted.
  - `view_draft` (`readOnlyHint: true`): reads the current active draft and expiration timestamp without consuming write quota.
  - `clear_draft` (`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: true`): clears the user's draft and deletes any pending cleanup alarm.
  - `submit_draft` (`readOnlyHint: false`, `idempotentHint: true`): validates the draft, calls shared transactional `createTenantOrder()` (`src/sales.ts`) with `draftId` under `app.current_org_id` RLS, inserts `orders` + all `order_items` atomically using server-side Neon prices, and clears the draft in `UserState` **only after Neon commits**. Retrying after a partial failure detects the existing `draft_id` row in Neon and returns `{ submitted: true, idempotentReplay: true }` with the same `order_id` instead of creating a duplicate order.
- **Per-User Write Rate Limit (`src/rateLimit.ts`, `UserState.checkAndRecordWrite`):**
  - Enforces **20 write-tool calls per 60 seconds** inside the user's single-threaded `UserState` DO (`this.ctx.storage.transaction`) at the start of all write tools: `add_to_draft`, `clear_draft`, `submit_draft`, `create_order`, `create_note`, `delete_note`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, and `add_policy_document`.
  - When exceeded, returns a recoverable `isError: true` message stating `(20/20 used)`, the exact reset timestamp, seconds to wait, and *"Do not retry before then."*
- **24-Hour Inactivity Alarm (`UserState.alarm`):** Each `addToDraft` schedules `setAlarm(now + 24h)`. When `alarm()` fires without incoming requests, `UserState` deletes expired draft state so stale drafts never accumulate; when no requests arrive after cleanup, Cloudflare evicts the idle DO from memory.

## 3. Security & Isolation
- Every `UserState` stub is addressed via `tenantObjectName(ctx, "user")` (`org:<orgId>:user:<userId>`) built strictly from D1-verified `resolveTenantContext()` claims. No MCP tool schema exposes `org_id`, `orgId`, `user_id`, or `userId`.
- Two users sharing the same `userId` in different companies resolve to distinct Durable Objects (`org:<orgA>:user:<id>` vs `org:<orgB>:user:<id>`).

## 4. Verification Results
- **TypeScript (`npm run typecheck`):** `wrangler types --include-runtime=false && tsc && tsc -p tsconfig.widgets.json` exited with `0` errors.
- **Widgets & Skills Build (`npm run build:widgets`):** Exited `0` (`orders-table` `435.9 KiB`, `sales-chart` `436.4 KiB`, `order-form` `436.2 KiB`).
- **Step 11 Tenancy, Concurrency, Alarm & Idempotency Tests (`npm run test:tenancy` -> `vitest.tenancy.config.mts`):** `1/1` file, `4/4` tests passed (`702ms`), proving:
  1. Object isolation (`org:org-alpha:user:user-shared` vs `org:org-beta:user:user-shared`, plus same-company isolation).
  2. Simultaneous `Promise.all` burst of 25 write calls allows strictly `20` and rejects `5` with recoverable retry-after errors, while quota refills after 61s and read tools / other users remain unaffected.
  3. Multi-item draft persistence, `24h` alarm expiration cleanup, and idempotent replay on `submit_draft` retries (`1` Neon order row per `draftId`).
  4. Non-member company rejection and schema/migration checks.
- **Workers Runtime Vitest (`vitest.config.mts` / `npx vitest run`):** Fails locally on Windows during `workerd` startup (`#0xc0000005` access violation from missing Microsoft Visual C++ Redistributable), so `src/index.test.ts` did not run locally; live production `/mcp` verification covered those runtime behaviors instead.
- **Live `/mcp` + OAuth Verification (`https://learn-mcp-step-11.syeda-rohab.workers.dev`):**
  - Unauthenticated `POST /mcp` -> `401` (`WWW-Authenticate`); `/.well-known/oauth-protected-resource` -> `200`.
  - Authenticated OAuth PKCE sessions confirmed Alpha (`shared`, `Y6HEkbEUTNkJmiFADIXSQJvrc74oPqSB`) multi-item draft build & submission (`18eff610-a47c-4725-8492-00cb86aabf48`), Beta (`enterprise`, `plsIQlY2d6FGKv5heYPSouTMv7QO9Tty`) isolation (`betaSawAlphaDraft: false`) + enterprise DB submission (`ffff7f0b-7fa0-4c7f-be64-2b53884afe40`), and live concurrent 20/min burst rejection (`1` setup + `19` allowed, `3` blocked with retry timestamp).

## 5. Client Compatibility & Screenshots
- **Claude Free (`claude.png`, `claude-rate-limit.png`):** Connected `https://learn-mcp-step-11.syeda-rohab.workers.dev/mcp` as `alpha.owner@stockroom.test`. Built a multi-message draft (`2 × Alpha Notebook` + `1 × Alpha Pen Set`), verified via `view_draft`, submitted via `submit_draft` (`54fa26bd-2315-4ae0-8869-7da9ff9c19c5`, `Total: PKR 620.00`, draft cleared), and triggered the 20/min Durable Object rate-limit error via `clear_draft` (`Rate limit exceeded: at most 20 write-tool calls per minute are allowed per user (20/20 used)...`). Disconnected `Learn MCP Step 11` afterward.
- **ChatGPT Free (`chatgpt.png`, `chatgpt-rate-limit.png`):** Connected `https://learn-mcp-step-11.syeda-rohab.workers.dev/mcp` as `beta.owner@stockroom.test` (`enterprise` tier). Built a multi-message draft for `Bilal Beta Enterprise` (`1` + `2` = `3` units of `Cold Sensor Pro`), verified via `view_draft`, submitted via `submit_draft` (`1a8e1ff2-0f76-495d-8e68-789597734de3`, `Draft cleared: Yes`), and triggered the 20/min Durable Object rate-limit error via `clear_draft` (`Rate limit exceeded...`). Deleted ONLY temporary `Learn MCP Step 11` afterward (`Learn MCP Step 06` preserved intact).

## 6. Learner Reflection

- **What I learned:** I learned that Durable Objects provide consistent, serialized state updates for each user, while Workers KV is eventually consistent. Naming each object using verified `(orgId, userId)` claims keeps users isolated across organizations. Idempotency keys ensure that retrying a draft submission does not create duplicate orders.

- **What was hard and how I got past it:** The biggest challenge was reaching the 10/10 Hyperdrive free-tier limit. I avoided paid resources and safely used encrypted TLS database secrets with the least-privilege `app_runtime` role instead. I also tested concurrent writes, 24-hour alarm cleanup, and rate limiting to verify the implementation.

- **What I will learn next on my own:** I want to learn how Cloudflare Queues work, how to process background jobs reliably, and how to build idempotent consumers that safely handle retries without duplicating operations.
