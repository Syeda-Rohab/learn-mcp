# Directory Submission & Compliance Package — Stockroom MCP (`learn-mcp-step-20`)

Prepared for **Claude Connectors Directory** and **ChatGPT Plugin Directory** (you do **not** have to publish publicly during the bootcamp; review materials and technical controls below satisfy Step 20 readiness).

---

## 1. Completed Claude Connectors Directory Checklist

Reference: `.claude/skills/build-mcp-app/references/directory-checklist.md` & Anthropic Review Criteria

| Criterion | Status | Implementation Proof |
| --- | --- | --- |
| **Auth (OAuth DCR / CIMD)** | **Complete** | Better Auth OAuth 2.1 + PKCE + Dynamic Client Registration (`/api/auth/oauth2/register`, `/.well-known/oauth-protected-resource`), audience-locked to `BETTER_AUTH_URL/mcp`. No static bearer tokens. |
| **Tool annotations** | **Complete** | All tools declare `title` + `readOnlyHint`, `destructiveHint`, `idempotentHint` (destructive actions also seal `requestState` HMAC confirmations). |
| **Tool names <= 64 chars, snake_case** | **Complete** | Enforced across all registered tools (including `get_my_plan`, `upgrade_plan`, `get_sales_kpis`, `list_orders`, etc.). |
| **Widget layout & WCAG-AA contrast** | **Complete** | 6 composable MCP App widgets (`kpi-card`, `orders-table`, `sales-chart`, `order-form`, `task-status`, `plan-status`) using compact cards (< 500px initial height, `autoResize: true`, zero nested scroll). |
| **Theming & CSP** | **Complete** | `html, body { background: transparent }`, `color-scheme: light dark`, `useDocumentTheme` + `useHostStyleVariables`, strict empty CSP `connectDomains: []`, `resourceDomains: []`. |
| **External links** | **Complete** | Plan upgrades from `PlanStatus` use `app.openLink({ url })` only (checkout occurs strictly outside chat), and Allowed Link URIs declare `https://checkout.stripe.com` + `https://learn-mcp-step-20.syedarohaba.workers.dev`. |
| **Billing & Cost Safety** | **Complete** | Server-side `CompanyMeter` DO (`org:<orgId>`) enforces monthly limits on every call; Stripe runs strictly in test mode (`sk_test_` / signed webhook sandbox). |
| **Privacy Policy & Terms URLs** | **Complete** | Live routes hosted on the Worker: `/privacy` and `/terms`. |

---

## 2. ChatGPT Plugin Directory Mode (`CHATGPT_DIRECTORY_LISTING`)

Per OpenAI Plugin Guidelines §5.1 (*Commerce and monetization*), a public ChatGPT Plugin Directory listing may not show plans, promote paid upgrades, or link out to checkout inside the plugin experience:
- Setting `DIRECTORY_MODE=chatgpt_listing` (environment var in `wrangler.jsonc`) keeps **100% of server-side usage limits active** inside `CompanyMeter` while:
  1. Hiding paid plan pricing comparison & Stripe Checkout links from `get_my_plan` and `PlanStatus` widget output.
  2. Suppressing upgrade links in limit-reached error messages (instructing workspace owners to manage workspace capacity via account settings outside ChatGPT).
  3. Keeping standard non-monetized MCP tools & MCP App widgets active.

---

## 3. Draft Privacy Policy (`/privacy`) & Terms of Service (`/terms`)

### Privacy Policy Summary (Served at `https://learn-mcp-step-20.syedarohaba.workers.dev/privacy`)
- **Controller:** Stockroom Back-Office Software (Bootcamp Demo Operator).
- **Data Processed:** Account email and company membership IDs (Cloudflare D1), business sales/orders/customer records isolated per tenant (`app.current_org_id` + forced RLS on Neon Postgres), temporary draft orders (Cloudflare Durable Objects, 24h auto-expiration), and monthly tool-call counts (`CompanyMeter` Durable Object).
- **Payment Data:** Stockroom never collects, stores, or transmits credit/debit card numbers in chat messages, widgets, logs, or Worker storage. Payments occur on Stripe's hosted Checkout pages; Stockroom stores only non-sensitive Stripe Checkout session IDs, customer/subscription IDs, and plan tier metadata.
- **Retention & Telemetry:** Structured logs redact bearer tokens, emails, and database URLs automatically (`redactSecrets()`). Users can clear active drafts anytime (`clear_draft`) or request tenant deletion via workspace administrators.

### Terms of Service Summary (Served at `https://learn-mcp-step-20.syedarohaba.workers.dev/terms`)
- Authorised company members access data solely for their verified active organization.
- Usage is subject to monthly workspace call quotas (`Free`: 5/mo demo cap, `Pro`: 2,000/mo, `Team`: 10,000/mo); exceeding monthly caps temporarily blocks further metered tool execution until quota resets (next UTC month) or a workspace admin/owner upgrades.
- Automated bulk imports and long-running reports terminate gracefully if a subscription is canceled before completion.

---

## 4. Reviewer Test Account Plan

Prepare two non-production sandbox tenants before submitting to Anthropic/OpenAI directory reviewers:

| Reviewer Account | Role & Tenant Tier | Purpose for Directory Reviewers |
| --- | --- | --- |
| `reviewer.owner@stockroom.test` | `owner` on **Alpha Distributors (`shared`)** | Exercises `get_my_plan`, `get_sales_kpis`, `list_orders`, `open_order_form`, hitting Free monthly quota (`5` metered calls), and completing a test-mode upgrade via `upgrade_plan` -> external checkout. |
| `reviewer.member@stockroom.test` | `member` (non-admin) on **Alpha Distributors** | Verifies non-admin callers can read orders/KPIs while `upgrade_plan`, `approve_report`, and `remove_member` return `403` / permission refusal. |
| `reviewer.beta@stockroom.test` | `owner` on **Beta Enterprise (`enterprise`)** | Verifies zero cross-tenant leakage (`list_orders`, `get_my_plan`, `CompanyMeter` usage completely isolated from Alpha). |

*(Provide temporary reviewer passwords only inside Anthropic/OpenAI's private submission portal form — never commit reviewer passwords to Git.)*

---

## 5. Screenshot Plan & What Remains Before Public Submission

- **Bootcamp step screenshots (committed in Step 20 folder):** `claude.png` and `chatgpt.png` showing limit enforcement + `get_my_plan` (`PlanStatus` widget) after a test-mode upgrade.
- **Public directory screenshots (before clicking Submit on claude.com / platform.openai.com):**
  1. Capture 3–5 PNGs >= `1000px` wide cropped strictly to the app response / widget UI (`OrdersTable`, `SalesChart`, `KpiCard`, `OrderForm`, `PlanStatus`) **with zero prompt text in frame** (`directory-checklist.md`).
  2. Set dedicated support email + custom branded production domain (`mcp.stockroom.example.com`) once paid DNS is active.
  3. Supply live Stripe `sk_test_` / `sk_live_` credentials only via `wrangler secret put` in a dedicated commercial account (never in bootcamp forks).
