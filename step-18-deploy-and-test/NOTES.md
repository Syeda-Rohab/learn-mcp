Live MCP Server URL: https://learn-mcp-step-18.syedarohaba.workers.dev/mcp

# Step 18: Deploying and Testing on claude.ai, Claude Desktop and ChatGPT — Build Notes

- **Production MCP URL:** `https://learn-mcp-step-18.syedarohaba.workers.dev/mcp` (Version ID: `91b91394-bb29-4be2-a58b-3e0da76439c3`)
- **Staging MCP URL:** `https://learn-mcp-step-18-staging.syedarohaba.workers.dev/mcp` (Version ID: `7e05bec8-e5d1-4709-92be-f028eed895c5`)
- **Project Defence Recording (`SUBMITTING.md` #10):** Pending — *record up to 5 minutes explaining one tool end to end and one tenant-isolation decision, then paste your video link here before submitting.*

---

## 1. Environments, Secrets & Zero-Cost Resources (Account #2, `$0`)

All Step 18 staging and production environments were deployed on Cloudflare Free **Account #2** (`syedarohaba@gmail.com`, `575683a94153bcc42c7c5b28455ad430`) and isolated PostgreSQL databases on the existing Neon Free project:

| Environment | Worker Name (`wrangler.jsonc`) | D1 Auth DB & KV Namespace | Queues + DLQs & Workflow | Neon Free DBs & Runtime Role (`13/13` Forced RLS) |
| --- | --- | --- | --- | --- |
| **dev** | `learn-mcp-step-18-dev` | Local emulated bindings via `npm run dev` | Local Queues / DO (`UserState`) / Workflow | Uses `.dev.vars` (gitignored) |
| **staging** | `learn-mcp-step-18-staging` | D1 `learn-mcp-step-18-staging-auth` (`d8b290df-43e7-43fb-b4fa-985a9a67f2c7`), KV `42d406da24324a9eb8816cc1aee0fe8f` | `learn-mcp-step-18-staging-order-imports` (+ `-dlq`), `learn-mcp-step-18-staging-events` (+ `-dlq`), `learn-mcp-step-18-staging-generate-sales-report` | `step18_staging_neondb`, `step18_staging_neondb_enterprise`, role `app_runtime_step18_staging` (`rolsuper: false, rolbypassrls: false`) |
| **production** | `learn-mcp-step-18` | D1 `learn-mcp-step-18-auth` (`20bb9e81-6100-4051-ade0-6be32e62ad51`), KV `ae3c5805de7b44e19e45b257679d8f58` | `learn-mcp-step-18-order-imports` (+ `-dlq`), `learn-mcp-step-18-events` (+ `-dlq`), `learn-mcp-step-18-generate-sales-report` | `step18_prod_neondb`, `step18_prod_neondb_enterprise`, role `app_runtime_step18_prod` (`rolsuper: false, rolbypassrls: false`) |

- **Secrets management:** Stored only in ignored local files (`.dev.vars`, `.dev.vars.staging`) and uploaded per environment with `wrangler secret bulk --env staging` and `wrangler secret bulk --env production` (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, `SHARED_DATABASE_URL`, `ENTERPRISE_DATABASE_URL`). Only `.dev.vars.example` is tracked in Git.
- **Custom domain ($0 policy):** Per `docs/quratulain-zero-cost-ai-workflow.md`, we kept Cloudflare's free `*.workers.dev` subdomains (`$0`) instead of purchasing a DNS domain; [RELEASING.md](RELEASING.md) documents the exact `custom_domain: true` route and `BETTER_AUTH_URL` audience switch when a custom domain is attached.

---

## 2. CI/CD Pipeline & Automated Release Gates

Implemented [step-18-cd.yml](../.github/workflows/step-18-cd.yml) with three gated jobs:
1. **`test`:** Runs on every push/PR touching `step-18-deploy-and-test/**`: `scripts/check-architecture.sh`, `npm run typecheck`, `USE_TEST_EMBEDDER=1 npm run test:tenancy` (which includes [environment-isolation.test.ts](test/tenancy/environment-isolation.test.ts)), Linux `workerd` tests (`npx vitest run --no-file-parallelism`), `npm run evals`, and Wrangler dry-run builds for both `--env staging` and `--env production`.
2. **`deploy-staging`:** Deploys `--env staging` on merges to `main`, verifies `/.well-known/oauth-protected-resource` (`200`) and unauthenticated `POST /mcp` (`401`), and gates promotion on `scripts/evals.mjs` (`MIN_EVAL_PASS_RATE=0.90` when `ANTHROPIC_API_KEY` CI secret is present, or clean `$0` skip when unset).
3. **`deploy-production`:** Protected by GitHub's `production` manual-approval Environment, deploys `--env production` (or rolls back via `workflow_dispatch` `rollback_production: true`), and runs production OAuth/MCP smoke probes.
- *CI Run Status:* Configured and dry-run verified locally; awaiting your commit and push to execute on GitHub.

---

## 3. Practice Rollback Verification (Real `wrangler rollback` Evidence)

Verified instant version rollback cleanly on **staging** (`learn-mcp-step-18-staging`):
1. Baseline `v1.0.0` deployed at Version ID `7e05bec8-e5d1-4709-92be-f028eed895c5`.
2. Deployed practice release `"v1.0.1-rollback-drill practice release"` -> Version ID `c1231371-b785-496b-a45e-fe5f8eb68baf`.
3. Executed `npx wrangler rollback --env staging --yes --message "Practice rollback drill back to v1.0.0"` -> **`SUCCESS Worker Version 7e05bec8-e5d1-4709-92be-f028eed895c5 has been deployed to 100% of traffic.`**
4. Verified post-rollback endpoints on staging: `GET /.well-known/oauth-protected-resource` -> `200`, unauthenticated `POST /mcp` -> `401`.

---

## 4. Verification, Cross-Tenant & Cross-Client Test Results

- **`bash scripts/check-architecture.sh`:** Passed (`0` violations across all 6 architecture rules).
- **`npm run typecheck`:** Passed (`0` errors across `wrangler types --env production`, `tsc`, and `tsconfig.widgets.json`).
- **`USE_TEST_EMBEDDER=1 npm run test:tenancy`:** **Passed `6/6` files, `24/24` tests** (`environment-isolation` `1/1`, `observability` `3/3`, `mcp-integration` `1/1`, `events` `4/4`, `cross-tenant` `6/6`, `security` `9/9`).
- **`npm run evals`:** Loaded `30` prompts (`19` read-only, `11` write/stateful) cleanly in `$0` mode (`ANTHROPIC_API_KEY` unset).
- **`npx wrangler deploy --dry-run` (`--env staging` & `--env production`):** Both exited `0`.
- **`npx vitest run --no-file-parallelism` (`vitest.config.mts`):** Fails locally on Windows (`#0xc0000005` `workerd` startup crash); Linux `workerd` (`test/runtime/worker.test.ts`) runs inside GitHub Actions `test` job.
- **Live Staging & Production Verification:**
  - Both `staging` and `production` migrated `15` Better Auth D1 tables (`200`), expose `36` MCP tools, passed `create_order` (`isError=false`), and enforced forced RLS (`Alpha` = `1` order, `Beta` cross-tenant = `0` orders).
  - **Cross-Environment Audience Isolation:** Sending a valid **staging** OAuth token to **production** `/mcp` returned **`HTTP 401`** (audience-bound JWT verification rejected cross-environment replay).
- **Cross-Client Results ([CROSS-CLIENT-TEST-PLAN.md](CROSS-CLIENT-TEST-PLAN.md)):**
  - **claude.ai ([claude.png](claude.png)):** Connected to `https://learn-mcp-step-18.syedarohaba.workers.dev/mcp`, completed OAuth PKCE (`/sign-in` + `/consent`), and ran `list_orders`, `get_sales_summary` (monthly), and `get_company_settings` (`PKR 1,900.00`, `Ayesha Retailers (production)`).
  - **ChatGPT Free ([chatgpt.png](chatgpt.png)):** Connected to `https://learn-mcp-step-18.syedarohaba.workers.dev/mcp` via Plugins custom MCP connector, authorized via `/consent`, ran `list_orders` (`OrdersTable`), `get_sales_summary` (`SalesChart` `1900.00`, `2026-12` bar), and `get_company_settings` (`All 3 calls successful`).
  - **Claude Desktop:** Not installed locally; documented open desktop verification column in `CROSS-CLIENT-TEST-PLAN.md`.

---

### Learner Reflection

- **What I learned:** I learned how to isolate `dev`, `staging`, and `production` cleanly in `wrangler.jsonc` with separate Workers, D1 auth databases, KV namespaces, Queues/DLQs, Workflows, and separate least-privilege Neon database roles, and saw firsthand how strict OAuth token `aud` binding rejects staging tokens on production (`HTTP 401`) and how `wrangler rollback` restores a prior version instantaneously.
- **Challenges faced:** Wrangler environments do not inherit top-level queues, KV, D1, Durable Object bindings, or Workflows automatically, and our queue router in `src/index.ts` and `src/events.ts` previously matched only exact Step 17 queue names; updating the queue handler to route `*-events` / `*-events-dlq` across both staging and production fixed cross-environment background delivery cleanly.
- **What I will learn next:** After pushing Step 18, verifying Linux CI, and recording the 5-minute project defence video, I will move on to Step 19 to build Stockroom's intent-driven generative UI sales dashboard.
