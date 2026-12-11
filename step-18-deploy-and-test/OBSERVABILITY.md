# Observability Guide — Stockroom MCP Server (`learn-mcp-step-18`)

Every MCP request, tool call, database query, Queue batch, and Workflow run emits structured JSON telemetry and Cloudflare Workers Observability signals (`logs` and `traces`).

---

## 1. Wrangler Configuration (`wrangler.jsonc`)

```jsonc
"observability": {
  "enabled": true,
  "logs": { "enabled": true, "head_sampling_rate": 1 },
  "traces": { "enabled": true, "head_sampling_rate": 1 }
}
```

Head sampling rate is `1` (`100%`) so every deployed MCP call and background Queue/Workflow span is captured within Cloudflare's Free Workers Logs & Traces tier (`$0`).

---

## 2. Telemetry Event Shapes (`src/observability.ts`)

| Event Type | Purpose | Safe Fields Logged (Zero Secrets / PII) |
| --- | --- | --- |
| `mcp_tool_call` | Per-tool outcome & latency (`emitToolTelemetry`) | `timestamp`, `event`, `traceId`, `tool`, `orgId`, `actorId` (opaque ID, emails redacted), `role`, `durationMs`, `result` (`ok` / `tool_error` / `error`), `errorType?` |
| `mcp_span` | Fine-grained dependency timings (`withSpan`) | `timestamp`, `event`, `traceId`, `spanId`, `parentSpanId?`, `span`, `orgId`, `actorId`, `durationMs`, `status` (`ok` / `error`), `attributes?` |
| `mcp_audit` | Security & authorization decisions (`emitAuditLog` in `src/security.ts`) | `timestamp`, `event`, `orgId`, `actorId`, `actorType` (`user` / `service`), `role`, `tool`, `outcome` (`allowed` / `denied` / `error` / `confirmation_required`), `durationMs`, `requestId`, redacted `reason?` |

All free-text attributes and error strings are filtered through `redactSecrets()` and key-name redaction (`/secret|token|password|key|email|phone|authorization|credential|url/i`).

---

## 3. Instrumented Span Hierarchy

1. **HTTP / MCP Ingress (`src/index.ts`)**: `mcp.http.request` -> OAuth token claim validation -> 1 MiB body guard -> per-tool `requireScopes` check -> MCP server dispatch.
2. **Tenant DB Access (`src/tenantRouter.ts`)**: `db.tenant.tx` -> `withTenantDb` connection setup, `BEGIN`, `set_config('app.current_org_id', ...)`, query execution, `COMMIT`.
3. **Background Queues (`src/imports.ts`, `src/events.ts`)**: `queue.import.batch` and `queue.events.batch` -> D1 active membership re-check -> Neon outbox/order writes -> delivery/ack.
4. **Cloudflare Workflows (`src/reports.ts`)**: `workflow.sales_report` -> durable paged scans -> `input_required` / `awaiting_approval` -> admin re-check & publish.

---

## 4. Live Captured Telemetry Evidence (`wrangler tail --format json`)

Captured from live deployment `https://learn-mcp-step-18.syedarohaba.workers.dev/mcp` (`Version ID: 00b8a441-f18e-47a3-bd50-b8350fe7f77f`):

```json
{"timestamp":"2026-12-11T02:28:05.842Z","event":"mcp_span","traceId":"e9b775f6-bcbd-488d-9982-2cc02651c6d1","spanId":"3683c56d-14e3-43","span":"db.tenant.tx","orgId":"ZasmnFPeaClz8thH6HCov8gYYJa2U407","actorId":"y2Wd58JpmZ9WmC3XNE1DDgyHeye0Nztl","durationMs":2252,"status":"ok","attributes":{"tier":"shared","dbBinding":"HYPERDRIVE"}}
{"timestamp":"2026-12-11T02:28:08.807Z","event":"mcp_tool_call","traceId":"e67d0994-f938-4001-9639-d4c793cc79e0","tool":"list_orders","orgId":"ZasmnFPeaClz8thH6HCov8gYYJa2U407","actorId":"y2Wd58JpmZ9WmC3XNE1DDgyHeye0Nztl","role":"oauth","durationMs":0,"result":"ok"}
{"timestamp":"2026-12-11T02:28:08.807Z","event":"mcp_span","traceId":"e67d0994-f938-4001-9639-d4c793cc79e0","spanId":"4365c693-12e3-40","span":"mcp.http.request","orgId":"ZasmnFPeaClz8thH6HCov8gYYJa2U407","actorId":"y2Wd58JpmZ9WmC3XNE1DDgyHeye0Nztl","durationMs":0,"status":"ok","attributes":{"tools":"list_orders"}}
```

**Observed Diagnostic Note:** `mcp.http.request` and `mcp_tool_call` report `durationMs: 0` because `handler.fetch(...)` returns the SSE stream `Response` immediately before the async Neon work runs inside the response body stream, whereas `db.tenant.tx` (`withTenantDb`) wraps the actual Postgres transaction and measures true Neon/Hyperdrive duration (`2143 ms` – `2252 ms`). Workers Traces (`observability.traces` at 100% head sampling) tracks the full Worker invocation envelope alongside those spans.

---

## 5. Where to Look When Something Breaks (Cloudflare Dashboard)

1. **Live Streaming Logs (Real-Time Debug):**
   - Terminal: `npx wrangler tail --format json` (filter with `event == "mcp_tool_call"` or `status == "error"`).
   - Dashboard: **Workers & Pages -> `learn-mcp-step-18` -> Logs** (Query Builder: filter by `orgId`, `tool`, `traceId`, or `result = error`).
2. **Traces & Latency Bottlenecks:**
   - Dashboard: **Workers & Pages -> `learn-mcp-step-18` -> Traces**.
   - Search by `traceId` from an `mcp_tool_call` log entry to compare `mcp.http.request` total duration vs `db.tenant.tx` (`withTenantDb`) duration. If `db.tenant.tx` dominates (> 2–5s), inspect Neon compute auto-suspend wake time or connection string configuration; if `queue.events.batch` retries repeat, check `event_outbox.last_error` (redacted).
3. **Metrics (Errors, CPU Time, Invocations):**
   - Dashboard: **Workers & Pages -> `learn-mcp-step-18` -> Metrics**.
   - Watch **Invocation Errors**, **5xx Rate**, **Duration (P50 / P99)**, and **Queue Backlog** on `learn-mcp-step-18-events-dlq` and `learn-mcp-step-18-order-imports-dlq`.
