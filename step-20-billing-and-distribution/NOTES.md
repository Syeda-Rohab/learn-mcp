Live MCP Server URL: https://learn-mcp-step-20.syedarohaba.workers.dev/mcp

# Step 20: Billing & Distribution (Plans, Metering, Stripe Test Mode & Directory Readiness) — Build Notes

- **Live MCP URL:** `https://learn-mcp-step-20.syedarohaba.workers.dev/mcp` (Version ID: `3a07e255-6d80-4dd3-b5d2-95996b1d3466`)
- **Privacy Policy:** `https://learn-mcp-step-20.syedarohaba.workers.dev/privacy`
- **Terms of Service:** `https://learn-mcp-step-20.syedarohaba.workers.dev/terms`
- **Distribution Guide & Checklists:** [DISTRIBUTION.md](DISTRIBUTION.md)

---

## 1. Billing, Metering & Directory Architecture

- **Plans Schema (`db/migrations/013_billing_plans.sql`, forced RLS `17/17` tables):**
  - `billing_plans`: `free` (`$0/mo`, `5` monthly tool calls, `1` report year), `pro` (`$29/mo`, `2,000` calls/mo, `5` report years), `team` (`$99/mo`, `10,000` calls/mo, `20` report years).
  - `company_plans`: per-company plan status (`active`, `past_due`, `canceled`), `monthly_call_limit`, `stripe_customer_id`, `stripe_subscription_id`, `last_event_created`.
  - `billing_checkout_sessions` & `stripe_webhook_events` + narrow `SECURITY DEFINER` owner lookups (`lookup_checkout_session_org`, `lookup_subscription_org`) granting `EXECUTE` only to `app_runtime_step20` while keeping forced RLS enforced on all tables.
- **Atomic Company Usage Metering ([src/companyMeter.ts](src/companyMeter.ts)):**
  - `CompanyMeter` Durable Object keyed strictly by `tenantObjectName(ctx, "org")` (`org:<orgId>`).
  - Serializes calls inside `ctx.storage.transaction`, resets counts cleanly on UTC month rollover (`YYYY-MM`), blocks `canceled` or over-limit companies on non-exempt tools, and leaves `get_my_plan`, `upgrade_plan`, and `list_my_companies` exempt so users can always inspect quota or upgrade.
- **Billing Tools, Widget & Webhooks ([src/billing.ts](src/billing.ts), [widgets/plan-status/main.tsx](widgets/plan-status/main.tsx)):**
  - `get_my_plan` paired with `PlanStatus` widget (`ui://stockroom/plan-status.html`, zero card inputs inside widget, external navigation via `app.openLink`, CSP `connectDomains: []`, `resourceDomains: []`).
  - `upgrade_plan` restricted strictly via `assertAdmin(ctx)` (`owner`/`admin` only), supports Stripe Checkout test mode (`sk_test_...` if configured, or signed `$0` test-mode checkout simulator at `/billing/test-checkout` with zero card fields), plus MCP URL-mode elicitation (`use_elicitation: true`) and universal markdown link fallback. Live Stripe keys (`sk_live_`) are rejected.
  - `POST /webhooks/stripe` verifies `Stripe-Signature` HMAC-SHA256 (`t=...,v1=...`), ignores untrusted webhook `metadata.org_id` in favor of DB owner lookup, deduplicates `stripe_webhook_events`, rejects older out-of-order `last_event_created` events, and syncs `CompanyMeter` DO immediately.
  - Queued bulk imports ([src/imports.ts](src/imports.ts)) and Cloudflare Workflows ([src/reports.ts](src/reports.ts)) call `checkActivePlanForJob` at runtime batch/step boundaries and halt cleanly if `status = 'canceled'`. Multi-year report confirmation ([src/tasks.ts](src/tasks.ts)) states monthly quota share.
  - `DIRECTORY_MODE=chatgpt_listing` compliance toggle hides pricing, upgrade hints, and `upgrade_plan` inside tools/widgets per OpenAI Plugin Guidelines §5.1 while continuing to enforce monthly quotas server-side.
  - Auth CPU fix ([src/auth.ts](src/auth.ts)): switched Better Auth password hashing to Web Crypto `PBKDF2-SHA256` (`100,000` iterations) after hitting Workers Free `Error 1102` (10 ms CPU limit) during scrypt sign-up/in bursts.

---

## 2. Provisioned Free-Tier Resources (`$0`, Account #2 Only)

| Resource | Identifier / Config | Cost |
| --- | --- | --- |
| Cloudflare Account #2 | `syedarohaba@gmail.com` (`575683a94153bcc42c7c5b28455ad430`, `0` paid subscriptions) | **$0** |
| Worker & Workflow | `learn-mcp-step-20`, `learn-mcp-step-20-generate-sales-report` (`compatibility_date: "2026-12-11"`) | **$0** |
| D1 Auth Database | `learn-mcp-step-20-auth` (`e17f4a96-c3ad-4225-9204-d0d3de686af2`, slot 7/10 Free, Better Auth tables migrated) | **$0** |
| KV & Durable Objects | `learn-mcp-step-20-notes` (`e436950f84634a06bd4f106975d9f747`), DOs `UserState` & `CompanyMeter` | **$0** |
| Queues & DLQs | `learn-mcp-step-20-order-imports` (+ `-dlq`), `learn-mcp-step-20-events` (+ `-dlq`) | **$0** |
| Neon Free Databases | `step20_neondb` & `step20_neondb_enterprise`, runtime role `app_runtime_step20` (`rolsuper: false, rolbypassrls: false`, `17/17` forced RLS tables) | **$0** |

---

## 3. Verification, Evaluation & Client Screenshot Results

- **`bash scripts/check-architecture.sh`:** Passed (`0` violations across all 6 architecture rules).
- **`npm run typecheck`:** Passed (`0` errors across `wrangler types`, `tsc`, and `tsconfig.widgets.json`).
- **`USE_TEST_EMBEDDER=1 npm run test:tenancy`:** **Passed `7/7` files, `29/29` tests**:
  - `test/tenancy/billing-and-metering.test.ts` (`5/5`): `20` concurrent calls on limit `10` allowed `10`, month rollover reset, exempt tools preserved, non-admin refused `upgrade_plan`, admin checkout + URL elicitation, `sk_live_` rejected, spoofed `metadata.org_id` ignored, tampered signatures `401`, duplicate & out-of-order events ignored, canceled subscription halted both queued import & durable workflow, `DIRECTORY_MODE=chatgpt_listing` compliance, `/privacy` + `/terms` HTML, and multi-year quota confirmation note.
  - Existing Step 15–19 suites (`24/24` across `events`, `cross-tenant`, `security`, `dashboard-kpis`, `mcp-integration`, `observability`).
- **`npm run evals` & `npm run eval:dashboard` & `evals/billing-prompts.json`:** Passed (`30` baseline prompts + `20` dashboard prompts + `6` Step 20 billing prompts validated in `$0` zero-cost mode; no `ANTHROPIC_API_KEY` spent).
- **Workers Runtime Suite (`npx vitest run` / `vitest.config.mts`):** Blocked locally on Windows by `#0xc0000005` `workerd` native crash (`MSVCP140`/runtime); runtime behavior was instead verified directly against the live Cloudflare Worker deployment and in Node Vitest.
- **Live Endpoint End-to-End Test (`https://learn-mcp-step-20.syedarohaba.workers.dev`):**
  - `/privacy` (`200`), `/terms` (`200`), `/.well-known/oauth-protected-resource` (`200`), unauthenticated `/mcp` (`401`), unsigned `/webhooks/stripe` (`401`).
  - Fresh OAuth PKCE user Alice: `39` MCP tools live; `get_my_plan` showed `Starter Free` (`0/5`); `list_orders` calls `1..5` succeeded and call `6` returned `isError: true` (`Monthly limit reached for Starter Free (5/5 tool calls used in 2026-12)`); `get_my_plan` remained accessible (`5/5`); signed `checkout.session.completed` webhook with spoofed `metadata.org_id` pointing to Bob upgraded ONLY Alice (`Growth Pro`, `2,000` calls/mo, `1,995` remaining), kept Bob on `Starter Free`, deduplicated repeat delivery (`duplicate: true`), ignored older out-of-order cancel (`staleIgnored: true`), and unblocked `list_orders`.
- **Cross-Client Live Proofs:**
  - **Claude Free ([claude.png](claude.png)):** Connected `Stockroom Step 20` via OAuth (`claude.ai`), hit the `5/5` Starter Free limit across `get_my_plan` + `list_orders` calls, invoked `upgrade_plan`, completed `$0` test-mode checkout at `/billing/test-checkout`, and ran `get_my_plan` showing **Growth Pro (active): 5/2000 monthly tool calls used (1995 remaining for 2026-12)**. *(Friction note: Claude initially truncated the final character of the long markdown link; using the full URL from tool output succeeded.)*
  - **ChatGPT Free ([chatgpt.png](chatgpt.png)):** Connected `Stockroom Step 20` custom MCP connector via OAuth (`chatgpt.com`), checked Starter Free (`0/5`), ran `upgrade_plan`, completed `$0` test-mode checkout, and ran `get_my_plan` showing **Growth Pro ($29/month, `0 / 2,000`, `2,000` Calls remaining, Status: Active)**.
- **Test-mode Note:** No personal Stripe account `STRIPE_SECRET_KEY` was available locally, so external checkout ran through the signed `$0` Worker test-mode checkout page (`/billing/test-checkout`) which delivers a real HMAC-signed `checkout.session.completed` payload into `POST /webhooks/stripe`. If a `STRIPE_SECRET_KEY=sk_test_...` secret is configured later, `upgrade_plan` automatically calls Stripe Checkout API v1 instead.

---

### Learner Reflection

- **What I learned:** Per-company billing must enforce limits atomically inside a company-keyed Durable Object (`org:<orgId>`), never trust `metadata.org_id` in incoming Stripe webhooks without verifying session/subscription ownership in Postgres under narrow lookup helpers, and keep payment collection strictly outside the chat widget (`app.openLink` + directory compliance mode `DIRECTORY_MODE=chatgpt_listing`).
- **Challenges faced:** Deploying Better Auth with its default JS scrypt password hasher exceeded Cloudflare Workers Free tier's 10 ms CPU budget (`Error 1102`) during consecutive sign-ups; switching password hashing in `src/auth.ts` to native Web Crypto `PBKDF2-SHA256` dropped cold startup/auth CPU well under the free limit. Also, Claude initially truncated the last hex character of a markdown checkout URL until expanded from tool output.
- **What I will learn next:** Next, I will move to Step 21 to design and build the Stockroom Inventory capstone MCP app from scratch under a clean Neon branch and required core + justified extras.
