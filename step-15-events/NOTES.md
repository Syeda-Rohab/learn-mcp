Live MCP Server URL: https://learn-mcp-step-15.syedarohaba.workers.dev/mcp

# Step 15: Events (`io.modelcontextprotocol/events`) — Build Notes & Checklist

## 1. Rubric Status Summary

| Rubric Item | Status | Verification & Notes |
| --- | --- | --- |
| Isolated `step-15-events/` copy & renamed resources | **Complete (Live)** | Deployed `learn-mcp-step-15` (`Version ID: 69138639-cbe2-439c-8f17-194478f646ae`, `compatibility_date: "2026-12-10"`) on **Account #2** (`syedarohaba@gmail.com`, Account ID `575683a94153bcc42c7c5b28455ad430`), completely isolated from Primary Account #1 (`7c80393da1feab5c0cf70dacd8b57c55`) and Steps 01–14. |
| Event definitions (`order.created`, `sales.threshold_reached`) | **Complete (Live)** | Defined & documented in `src/events.ts`. `order.created` carries `{ orderId, total, currency, customerName, itemCount, orderDate, untrustedFields }` (never phone, address, email, or payment notes). `sales.threshold_reached` carries `{ month, total, currency, threshold, triggeringOrderId }`. |
| Transactional outbox migration & atomic emit | **Complete (Live)** | Applied `001`–`011` (`011_event_outbox.sql`) to `step15_neondb` (shared) and `step15_neondb_enterprise` (enterprise) under least-privilege `app_runtime_step15` (`rolsuper: false, rolbypassrls: false`, forced RLS). `createTenantOrder` (`src/sales.ts`) writes outbox rows inside the order transaction so rolled-back orders emit zero events and `sales.threshold_reached` fires at most once per month per company. |
| Async Queue fan-out, DLQ & idempotent consumer | **Complete (Live)** | `publishOutboxEventsToQueue` + `handleEventsQueueBatch` wired to real Cloudflare Queues `learn-mcp-step-15-events` and `learn-mcp-step-15-events-dlq`; failed post-commit queue sends leave `status = 'pending'` in `event_outbox` for recovery. |
| Subscriptions, dedup & threshold state in Durable Objects | **Complete (Live)** | Stored per subscriber inside `UserState` DO (`org:<orgId>:user:<userId>`) + tenant-scoped subscriber index in KV (`org:<orgId>:event-subscribers`), deduplicated per `(subscriptionId, eventId)` and `lastThresholdNotified`. |
| All 3 Events modes (`poll`, `push`, `webhook`) + fallback | **Complete (Live)** | Registered `events/list`, `events/subscribe`, `events/unsubscribe`, `events/poll`, and `events/stream` on `server.server` alongside plain fallback tools `list_recent_events`, `subscribe_sales_events`, and `unsubscribe_sales_events`. |
| Security: cross-tenant isolation, D1 re-check, SSRF & injection | **Complete (Live)** | Delivery carries `{ orgId, userId, requestId }`, re-checks D1 `member` live, blocks non-HTTPS / credentials / localhost / private & metadata IPs / IPv6 local targets (`validateWebhookUrl`), uses `redirect: "manual"`, signs webhooks with Standard Webhooks HMAC-SHA256 (`v1,...`), and marks `customerName` as untrusted data. |
| Events -> Tasks & Widgets flow | **Complete (Verified)** | Event payloads attach `suggestedFollowUp` hints routing `order.created` -> `list_orders` (`OrdersTable`) / `get_sales_summary` (`SalesChart`) and `sales.threshold_reached` -> `generate_sales_report` (`TaskStatus` widget); documented in `src/skills/monthly-sales-review/SKILL.md` and `WIDGET_SELECTION.md`. |
| Typecheck, bundle check & automated tests | **Complete (Local Pass)** | `npm run typecheck`: `0` errors. `USE_TEST_EMBEDDER=1 npm run test:tenancy`: `2/2` files, `10/10` tests passed (`test/events/events.test.ts` `4/4`, `test/tenancy/cross-tenant.test.ts` `6/6`). |
| Claude Free & ChatGPT Free verification & screenshots | **Complete (Verified)** | Tested against `https://learn-mcp-step-15.syedarohaba.workers.dev/mcp` via OAuth (`step-15-events/claude.png` and `step-15-events/chatgpt.png`). Both rendered `order.created` and `sales.threshold_reached` events via `list_recent_events` (fallback) without touching `Learn MCP Step 06`. |
| Project Defence walkthrough outline (Milestone Step 15) | **Ready** | Walkthrough notes for `create_order` -> outbox -> `EVENTS_QUEUE` -> `list_recent_events`, tenant isolation, and DO design trade-offs are documented below. |

## 2. Provisioned Free-Tier Resources (`$0` Cost, Account #2)

| Resource | Identifier / Binding | Cost |
| --- | --- | --- |
| Cloudflare Account #2 | `syedarohaba@gmail.com` (`575683a94153bcc42c7c5b28455ad430`, 0 paid subscriptions) | **$0** |
| Worker & Workflow | `learn-mcp-step-15` (`69138639-cbe2-439c-8f17-194478f646ae`), `learn-mcp-step-15-generate-sales-report` (`GENERATE_SALES_REPORT`) | **$0** |
| D1 Auth Database | `learn-mcp-step-15-auth` (`0a663f77-7505-45e9-8d4e-3d3425614e5c`, all 15 Better Auth tables) | **$0** |
| KV Namespace | `NOTES` (`6e5d3aaa9acc49019eb660423fa66e46`) | **$0** |
| Queues & DLQs | `learn-mcp-step-15-events` + `-dlq` (`EVENTS_QUEUE`), `learn-mcp-step-15-order-imports` + `-dlq` (`ORDER_IMPORTS_QUEUE`) | **$0** |
| Durable Object | `UserState` (`USER_STATE`, SQLite-backed) | **$0** |
| Isolated Neon DBs | `step15_neondb` & `step15_neondb_enterprise`, runtime role `app_runtime_step15` (`NOBYPASSRLS`) | **$0** |

## 3. Architecture & Trade-Off: Per-User `UserState` DO vs Per-Company DO

- **Chosen design:** Subscriptions, per-user delivered event IDs (`deliveredEventIds`), push inbox (`pushInbox`), and `lastThresholdNotified` live in each user's **`UserState` Durable Object** keyed by `org:<orgId>:user:<userId>`, paired with a tenant-scoped subscriber index (`org:<orgId>:event-subscribers`) in KV and company-wide monthly threshold deduplication (`event_outbox_org_dedup_uidx`) in Postgres.
- **Trade-off vs One Company DO (`org:<orgId>`):**
  - *Per-user `UserState` DO (used here):* Reuses Step 11's existing SQLite DO class cleanly without adding a second DO class or single-object write hot spot; keeps drafts, write rate limits, push inbox, and subscriptions cleanly partitioned per `(orgId, userId)`, while relying on the KV subscriber directory + live D1 `member` check on fan-out.
  - *Single Company DO (`org:<orgId>`):* Centralizes fan-out in one object (zero KV directory lookup), at the cost of concentrating all members' subscription writes/storage in one DO instance and still needing D1 checks before external delivery.

## 4. Client Support Status (MCP Events Extension)

Per the [MCP Extensions Client Support Matrix](https://modelcontextprotocol.io/extensions/client-matrix) and `step-15-events/README.md`:
- **`io.modelcontextprotocol/events` is a Beta extension** (`poll`, `push`, `webhook` delivery modes).
- **Claude Free (`claude.ai`, [claude.png](claude.png)):** Lists no native `io.modelcontextprotocol/events` support yet; connected via OAuth `/mcp`, ran `create_order` (`57cf4109-8884-435c-9d33-124198df3083`, PKR 600) and `list_recent_events` displaying both `order.created` and `sales.threshold_reached` (PKR 1,200 total vs PKR 1,000 threshold).
- **ChatGPT Free (`chatgpt.com`, [chatgpt.png](chatgpt.png)):** Client matrix notes webhook-only support rolling out; connected via custom MCP plugin OAuth, ran `list_recent_events`, and displayed the 4 `order.created` events (PKR 2,400 total) and `sales.threshold_reached` (PKR 1,200).

## 5. Verification Results (Commands & Live Run)

- **`npm run build:widgets`:** Passed (`orders-table` `435.9 KiB`, `sales-chart` `436.4 KiB`, `order-form` `436.2 KiB`, `task-status` `438.4 KiB`).
- **`npm run typecheck`:** Passed (`0` errors).
- **`USE_TEST_EMBEDDER=1 npm run test:tenancy`:** **Passed (`2/2` files, `10/10` tests)** (`test/events/events.test.ts` `4/4` covering SSRF blocking, transactional outbox rollback, monthly single-threshold dedup, cross-tenant isolation, D1 member-removal pruning, Standard Webhooks HMAC, duplicate delivery idempotency, redirect trap rejection, `events/list`/`subscribe`/`poll`/`unsubscribe`, and post-commit Queue failure resilience + `test/tenancy/cross-tenant.test.ts` `6/6` regression).
- **`npm run migrate:tenants` (`001`–`011`):** Passed across both `step15_neondb` and `step15_neondb_enterprise`; verified `app_runtime_step15` (`rolsuper: false`, `rolbypassrls: false`) and forced RLS (`unforced=0`).
- **Live End-to-End Verification (`https://learn-mcp-step-15.syedarohaba.workers.dev/mcp`):**
  - `POST /migrate`: `200`, all `15` Better Auth tables created in `learn-mcp-step-15-auth`.
  - `GET /.well-known/oauth-protected-resource`: `200`; unauthenticated `POST /mcp`: `401`.
  - `events/list` returned `2` event definitions; `subscribe_sales_events` rejected `http://127.0.0.1/bad` (`isError: true`).
  - `events/subscribe` created `poll` & `push` subscriptions in `UserState` DO.
  - Triggered 3 live Alpha orders (`600` -> `['order.created']`, `1200` -> `['order.created', 'sales.threshold_reached']`, `1800` -> `['order.created']` with no duplicate threshold).
  - Queue consumer delivered live: `list_recent_events` (`4` Alpha events, statuses `delivered`/`queued`), `events/poll` (`4`), `events/stream` (`pushInbox: 3`, `lastThresholdMonth: 2026-12`).
  - **Cross-tenant Beta check (`beta.step15@stockroom.test`):** `list_recent_events` returned `0` events.
- **`npx vitest run --no-file-parallelism` (`vitest.config.mts`):** Failed locally on Windows `workerd` startup (`MiniflareCoreError [ERR_RUNTIME_FAILURE]` `#0xc0000005`, missing Visual C++ Redistributable), so `src/index.test.ts` did not run in `workerd`.

## 6. Project Defence Walkthrough (Step 15 Milestone)

Key points covered for the Step 15 architecture walkthrough:

1. **End-to-end demo:** Run `create_order` and `list_recent_events` against `https://learn-mcp-step-15.syedarohaba.workers.dev/mcp` in Claude Free and ChatGPT Free.
2. **One tool, end to end:** Trace `create_order` -> `createTenantOrder` (`src/sales.ts`) -> `writeOrderEventsToOutbox` -> `public.event_outbox` (`db/migrations/011_event_outbox.sql`) -> `EVENTS_QUEUE` -> `handleEventsQueueBatch` (`src/events.ts`) -> `list_recent_events`.
3. **One tenant-isolation decision:** Show how `TenantContext` (`src/tenant.ts`) resolves `orgId` from verified OAuth claims + live D1 `member`, sets `app.current_org_id` per transaction under forced RLS, and re-checks D1 membership in `handleEventsQueueBatch` before delivering (proven by `test/events/events.test.ts` cross-tenant and removed-member tests).
4. **Design choices:** Explain storing subscriptions, delivery deduplication, and last threshold state per user in `UserState` DO (`org:<orgId>:user:<userId>`) with a monthly Postgres dedup index, plus webhook SSRF protection (`validateWebhookUrl`, `redirect: "manual"`, and Standard Webhooks HMAC signing).

---

### 1. What I learned
I learned how to implement the MCP Events extension (`order.created` and `sales.threshold_reached`) using the transactional outbox pattern in Postgres (`public.event_outbox`), async fan-out over Cloudflare Queues (`EVENTS_QUEUE`), and per-user subscription and deduplication state inside Durable Objects (`UserState`), alongside a `list_recent_events` fallback tool for clients that do not natively support Events yet.

### 2. Challenges faced
The main challenges were ensuring failed or rolled-back orders never emit events, preventing duplicate monthly `sales.threshold_reached` alerts, isolating all Step 15 resources cleanly on Cloudflare Account #2 without affecting earlier steps, and validating webhook callbacks against localhost/private IPs and unsafe redirects. I solved these by writing outbox records inside the order transaction with a monthly unique index, keeping `pending` outbox recovery intact, re-checking D1 company membership before Queue delivery, and enforcing `validateWebhookUrl` with `redirect: "manual"` and HMAC signatures.

### 3. What I will learn next
Next, I will explore deeper security hardening and threat modeling for MCP servers in Step 16, including tighter token scopes, least-privilege controls, and confirmation flows for sensitive actions.
