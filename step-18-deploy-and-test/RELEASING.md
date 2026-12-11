# Release Runbook & Rollback Checklist — Stockroom MCP (`learn-mcp-step-18`)

Follow this checklist for every staging and production release. Never deploy untested code straight from a laptop to production.

---

## 1. Environments, Isolation & Custom Domain Strategy

| Environment | Worker Name | Endpoint (`$0` Free Tier) | Neon DBs (`001`–`012`) & Role | D1 Auth DB & KV |
| --- | --- | --- | --- | --- |
| **dev** | `learn-mcp-step-18-dev` | `http://localhost:8787/mcp` (Miniflare local) | `step18_staging_*` (or local `.dev.vars`) | Local emulated D1 / KV / Queues / DO |
| **staging** | `learn-mcp-step-18-staging` | `https://learn-mcp-step-18-staging.syedarohaba.workers.dev/mcp` | `step18_staging_neondb`, `step18_staging_neondb_enterprise` (`app_runtime_step18_staging`) | `learn-mcp-step-18-staging-auth`, `learn-mcp-step-18-staging-notes` |
| **production** | `learn-mcp-step-18` | `https://learn-mcp-step-18.syedarohaba.workers.dev/mcp` | `step18_prod_neondb`, `step18_prod_neondb_enterprise` (`app_runtime_step18_prod`) | `learn-mcp-step-18-auth`, `learn-mcp-step-18-notes` |

### Adding a Custom Domain (When Paid DNS Is Configured)
Per `docs/quratulain-zero-cost-ai-workflow.md`, the live deployment stays on `*.workers.dev` for `$0` cost. When Stockroom activates a custom domain (`mcp.stockroom.example.com`) on Cloudflare DNS:
1. Add to `env.production` in `wrangler.jsonc`:
   ```jsonc
   "routes": [{ "pattern": "mcp.stockroom.example.com/*", "custom_domain": true }]
   ```
2. Update `env.production.vars.BETTER_AUTH_URL` to `"https://mcp.stockroom.example.com"`.
3. Re-authenticate existing MCP clients because `RESOURCE_URL` and OAuth token `aud` claims bind strictly to the active URL (`verifyTokenClaimsForServer`).

---

## 2. Pre-Release Checklist (Staging -> Production)

1. **Versioning & Changelog:** Bump `"version"` in `package.json` / `McpServer` metadata and add release notes below before deploying.
2. **Code & Security Gates (`.github/workflows/step-18-cd.yml`):**
   - [ ] `bash scripts/check-architecture.sh` passes (`0` violations)
   - [ ] `npm run typecheck` passes (`0` errors)
   - [ ] `USE_TEST_EMBEDDER=1 npm run test:tenancy` passes (including `environment-isolation.test.ts` + cross-tenant suite)
   - [ ] Linux `workerd` suite (`npx vitest run --no-file-parallelism`) passes in CI
3. **Secrets & Migrations Check:**
   - [ ] Secrets uploaded **per environment** via `wrangler secret bulk --env staging` / `--env production` (never committed)
   - [ ] Any new Neon SQL migrations applied + verified forced RLS (`13/13` tables) BEFORE Worker deploy; schema changes remain backward-compatible with the previous Worker version so rollback is instant!
4. **Staging Deploy & Eval Gate:**
   - [ ] Deploy staging (`npm run deploy:staging`)
   - [ ] Verify staging OAuth metadata (`GET /.well-known/oauth-protected-resource -> 200`) & unauth `/mcp` (`POST /mcp -> 401`)
   - [ ] Run automated/manual evals against staging (`evals/prompts.json`) and block release if pass rate drops below `90%`
   - [ ] Walk through `CROSS-CLIENT-TEST-PLAN.md` in Claude & ChatGPT
5. **Manual Production Approval & Gradual Rollout:**
   - Approve GitHub Environment `production` or run gradual percentage rollout:
     ```cmd
     cd step-18-deploy-and-test
     npx wrangler versions upload --env production
     npx wrangler versions deploy <NEW_VERSION_ID>@10 <PREV_VERSION_ID>@90 --env production -y
     ```
   - Watch logs & traces for 15 minutes, then promote to `<NEW_VERSION_ID>@100`.

---

## 3. Post-Release Monitoring (First 60 Minutes)

Watch live structured telemetry using:
```cmd
npx wrangler tail learn-mcp-step-18 --format json
```
Key signals from `OBSERVABILITY.md`:
- **`mcp_tool_call` (`result: "error"`):** Alert on sudden 5xx / HTTP error spikes or tool validation failures.
- **`mcp_audit` (`outcome: "denied"`):** Watch for OAuth audience (`aud`) mismatches after URL changes or unexpected cross-tenant errors.
- **`mcp_span` (`db.tenant.tx`):** Watch latency (> 5s indicates Neon suspend/cold-start or slow query) and Queue backlog (`learn-mcp-step-18-events-dlq`, `learn-mcp-step-18-order-imports-dlq`).

---

## 4. Instant Rollback Procedure

If error rates spike or a client integration breaks after release:
```cmd
cd step-18-deploy-and-test
npx wrangler deployments list --env production
npx wrangler rollback --env production --yes --message "Rollback after post-release error spike"
```
Verify immediately after rollback:
```cmd
curl -s -o NUL -w "PRM:%{http_code}\n" https://learn-mcp-step-18.syedarohaba.workers.dev/.well-known/oauth-protected-resource
curl -s -X POST -H "Content-Type: application/json" -d "{}" -o NUL -w "MCP:%{http_code}\n" https://learn-mcp-step-18.syedarohaba.workers.dev/mcp
```

---

## 5. Changelog

- **`v1.0.0` (2026-12-11):** Initial isolated multi-environment release (`dev`, `staging`, `production`) on Cloudflare Free Account #2 + isolated staging/production Neon Free databases (`step18_staging_*`, `step18_prod_*`), staging-gated CI/CD (`.github/workflows/step-18-cd.yml`), cross-client test plan, and verified practice rollback.
- **`v1.0.1-rollback-drill` (2026-12-11):** Practice release deployed to `learn-mcp-step-18-staging` and immediately rolled back to the prior healthy version via `npx wrangler rollback --env staging --yes`.
