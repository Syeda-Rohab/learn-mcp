# Cross-Client Manual Test Plan — Stockroom MCP (`learn-mcp-step-18`)

Run this checklist against **staging** (`https://learn-mcp-step-18-staging.syedarohaba.workers.dev/mcp`) before promoting a release, and verify **production** (`https://learn-mcp-step-18.syedarohaba.workers.dev/mcp`) immediately after deploy across all three target hosts:

- **claude.ai** (Web — Primary)
- **Claude Desktop** (macOS/Windows Desktop — Primary)
- **ChatGPT** (Web Custom MCP Connector — Required)

---

## 1. Auth, Tenant Selection & Metadata Parity

| Check | claude.ai | Claude Desktop | ChatGPT | Notes |
| --- | --- | --- | --- | --- |
| Protected Resource Metadata (`/.well-known/oauth-protected-resource`) loads | [x] Verified | [ ] Not installed on host | [x] Verified | Audience strictly matches `BETTER_AUTH_URL` (`staging` vs `production`). |
| OAuth PKCE sign-in & `/consent` approval succeed | [x] | [ ] Desktop | [x] | Test users in Alpha (`shared`) vs Beta (`enterprise`). |
| Multi-company user sees `/select-org` and receives company-scoped JWT | [x] | [ ] Desktop | [x] | Calling `list_my_companies` confirms active tenant only. |
| Second company (`Beta Enterprise`) sees 0 Alpha orders/notes/events | [x] | [ ] Desktop | [x] | Forced Postgres RLS + D1 re-check enforced. |

---

## 2. Read-Only Tools & Generative UI Widgets

| Prompt / Action | Expected Tool + Widget | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| "Show our recent Stockroom orders." | `list_orders` + `OrdersTable` | [x] Rendered | [ ] Desktop | [x] Rendered |
| "Show monthly revenue breakdown." | `get_sales_summary` (`groupBy="month"`) + `SalesChart` | [x] Rendered | [ ] Desktop | [x] Rendered |
| "Open the new order form." | `open_order_form` + `OrderForm` | [x] Rendered | [ ] Desktop | [x] Rendered |
| "Show the Stockroom database tables." | `describe_schema` (13 tables) | [x] | [ ] Desktop | [x] |
| "Search company sales policy for returns." | `search_sales_policy` (cited or clean abstention below `0.55`) | [x] | [ ] Desktop | [x] |
| "List recent customer notes and company settings." | `list_notes`, `get_company_settings` | [x] | [ ] Desktop | [x] |

---

## 3. Writes, Destructive Confirmations & Async Workflows

| Tool / Flow | Expected Security & Extension Behavior | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- |
| `cancel_order` without confirmation | Returns signed `confirmation_required` challenge (`isError: false`, `requestState` HMAC-sealed) | [x] | [ ] Desktop | [x] |
| `delete_note` without confirmation | Refuses destructive delete until signed challenge / `confirm_phrase` provided | [x] Verified | [ ] Desktop | [x] Verified |
| `add_to_draft` -> `view_draft` -> `submit_draft` | Persistent per-user/org Durable Object state (`UserState`), atomic Neon insert | [x] | [ ] Desktop | [x] |
| `bulk_import_orders` / `get_import_status` | Queued async batch on `learn-mcp-step-18-order-imports`, tenant-isolated status | [x] | [ ] Desktop | [x] |
| `generate_sales_report` (2025–2026) | Cloudflare Workflow + MCP Tasks `TaskStatus` widget / `input_required` gate | [x] Supported (Tasks) | [ ] Desktop | [x] Fallback poll via `get_report_status` |
| `subscribe_sales_events` / `list_recent_events` | Outbox + Queue delivery, `list_recent_events` works in clients without Events push | [x] | [ ] Desktop | [x] |
| `monthly-sales-review` & `company-playbook` skills | Shared playbook + private per-company Neon settings (`cacheScope: "private"`) | [x] Beta (`skills/*`) | [ ] Desktop | [ ] Fallback (`get_company_settings`) |

---

## 4. Known Client Differences Observed

1. **MCP Tasks & Skills extensions:** `claude.ai` surfaces richer Task status & `skills/*` support while **ChatGPT** relies cleanly on the built-in tool fallbacks (`get_report_status`, `get_company_settings`, two-call `confirmation_required`).
2. **Destructive elicitation UI:** When a host does not interactively render an inline `elicitInput` modal, the server safely returns the signed `requestState` HMAC token for explicit two-step confirmation bound to `{ orgId, userId, toolName, argsHash, exp }`.
3. **Widget host theming:** Both clients render `@modelcontextprotocol/ext-apps` single-file React widgets cleanly with `useDocumentTheme` / `useHostStyleVariables`; production release gates require zero raw `<script>` errors and accurate fallback text whenever widgets are collapsed.
