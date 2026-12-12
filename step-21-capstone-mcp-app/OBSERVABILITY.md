# Observability — Stockroom Inventory Capstone (Step 21)

- **Structured Request & DB Tracing (`src/observability.ts`):** Emits JSON logs (`mcp_span`, `mcp_tool`, `mcp_audit`) on `/mcp` HTTP requests and `db.tenant.tx` Postgres transactions with `traceId`, `spanId`, `orgId`, `actorId`, `durationMs`, and scrubbed `errorType`.
- **PII / Secret Scrubbing (`redactSecrets`):** Bearer tokens, Postgres connection URIs, hex secrets >= 48 chars, and `sk_live_/sk_test_/whsec_` strings are automatically redacted prior to logging.
- **Cloudflare Runtime Observability (`wrangler.jsonc`):** `observability.enabled: true` (`head_sampling_rate: 1` for logs and traces).
