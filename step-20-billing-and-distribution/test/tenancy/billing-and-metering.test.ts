import { beforeEach, describe, expect, it, vi } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import {
  checkActivePlanForJob,
  currentBillingPeriodKey,
  enforceCompanyBillingQuota,
  handleStripeWebhookRequest,
  registerBillingTools,
  renderLegalPage,
  signHmacHex,
  type BillingDeps,
} from "../../src/billing";
import { CompanyMeterCore, InMemoryCompanyMeterStorage } from "../../src/companyMeter";
import { handleImportQueueBatch } from "../../src/imports";
import { runSalesReportWorkflow, type WorkflowStepRunner } from "../../src/reports";
import { createSalesReportTask } from "../../src/tasks";
import type { TenantContext } from "../../src/tenant";

vi.mock("cloudflare:workers", () => ({
  env: {},
  DurableObject: class {},
  WorkflowEntrypoint: class {},
}));

interface BillingTestStore {
  companyPlans: Map<
    string,
    {
      org_id: string;
      plan_id: "free" | "pro" | "team";
      status: "active" | "past_due" | "canceled";
      monthly_call_limit: number;
      stripe_customer_id: string | null;
      stripe_subscription_id: string | null;
      last_event_created: number;
    }
  >;
  checkoutSessions: Map<
    string,
    {
      session_id: string;
      org_id: string;
      requested_plan_id: string;
      created_by_user_id: string;
      status: string;
    }
  >;
  webhookEvents: Set<string>;
  imports: Map<string, { org_id: string; import_id: string; status: string; refusal_reason: string | null }>;
  reports: Map<
    string,
    {
      org_id: string;
      report_id: string;
      run_id: string;
      user_id: string;
      year: number;
      end_year: number;
      status: string;
      current_step: string;
      progress_percent: number;
      status_message: string;
      input_request_json: unknown;
      idempotency_key: string | null;
      total_orders: number;
      total_units: number;
      total_revenue: number;
      summary_json: unknown;
      approved_by_user_id: string | null;
      published_at: string | null;
      error_reason: string | null;
      refusal_reason: string | null;
      cancellation_reason: string | null;
      created_at: string;
      updated_at: string;
    }
  >;
  members: Map<string, string>;
}

let store: BillingTestStore;
let meterMap: Map<string, CompanyMeterCore>;

const WEBHOOK_SECRET = "whsec_test_step20_unit_secret_123456";
const HMAC_SECRET = "hmac_test_step20_unit_secret_abcdef1234567890";

vi.mock("../../src/tenantRouter", () => {
  const exec = async (orgId: string, sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM public.company_plans")) {
      const targetOrg = String(params[0] ?? orgId);
      const row = store.companyPlans.get(targetOrg);
      return {
        rows: row ? [row] : [],
        rowCount: row ? 1 : 0,
      };
    }

    if (sql.includes("INSERT INTO public.billing_checkout_sessions")) {
      const [sessionId, pOrgId, requestedPlanId, createdBy] = params as [
        string,
        string,
        string,
        string,
      ];
      store.checkoutSessions.set(sessionId, {
        session_id: sessionId,
        org_id: pOrgId,
        requested_plan_id: requestedPlanId,
        created_by_user_id: createdBy,
        status: "open",
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE public.billing_checkout_sessions")) {
      const [pOrgId, sessionId] = params as [string, string];
      const existing = store.checkoutSessions.get(sessionId);
      if (existing && existing.org_id === pOrgId) {
        existing.status = "completed";
      }
      return { rows: [], rowCount: existing ? 1 : 0 };
    }

    if (sql.includes("INSERT INTO public.stripe_webhook_events")) {
      const [, eventId] = params as [string, string];
      if (store.webhookEvents.has(eventId)) {
        return { rows: [], rowCount: 0 };
      }
      store.webhookEvents.add(eventId);
      return { rows: [{ event_id: eventId }], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO public.company_plans")) {
      const [pOrgId, planId, status, limit, custId, subId, created] = params as [
        string,
        "free" | "pro" | "team",
        "active" | "past_due" | "canceled",
        number,
        string | null,
        string | null,
        number,
      ];
      const existing = store.companyPlans.get(pOrgId);
      store.companyPlans.set(pOrgId, {
        org_id: pOrgId,
        plan_id: planId,
        status,
        monthly_call_limit: limit,
        stripe_customer_id: custId ?? existing?.stripe_customer_id ?? null,
        stripe_subscription_id: subId ?? existing?.stripe_subscription_id ?? null,
        last_event_created: Math.max(existing?.last_event_created ?? 0, Number(created)),
      });
      return { rows: [], rowCount: 1 };
    }

    if (sql.includes("UPDATE public.imports") && sql.includes("status = 'refused'")) {
      const [, importId, reason] = params as [string, string, string];
      const imp = store.imports.get(importId);
      if (imp) {
        imp.status = "refused";
        imp.refusal_reason = reason;
      }
      return { rows: [], rowCount: imp ? 1 : 0 };
    }

    if (sql.includes("SELECT COUNT(*)::int AS cnt") && sql.includes("FROM public.orders")) {
      return { rows: [{ cnt: 42 }], rowCount: 1 };
    }

    if (sql.includes("INSERT INTO public.reports")) {
      const [pOrgId, reportId, userId, year, endYear, status, step, progress, msg, inputReq, key] =
        params as [
          string,
          string,
          string,
          number,
          number,
          string,
          string,
          number,
          string,
          string | null,
          string | null,
        ];
      const now = new Date().toISOString();
      const row = {
        org_id: pOrgId,
        report_id: reportId,
        run_id: reportId,
        user_id: userId,
        year,
        end_year: endYear,
        status,
        current_step: step,
        progress_percent: progress,
        status_message: msg,
        input_request_json: inputReq ? JSON.parse(inputReq) : null,
        idempotency_key: key,
        total_orders: 0,
        total_units: 0,
        total_revenue: 0,
        summary_json: null,
        approved_by_user_id: null,
        published_at: null,
        error_reason: null,
        refusal_reason: null,
        cancellation_reason: null,
        created_at: now,
        updated_at: now,
      };
      store.reports.set(reportId, row);
      return { rows: [row], rowCount: 1 };
    }

    if (sql.includes("SELECT status FROM public.reports")) {
      const [, reportId] = params as [string, string];
      const r = store.reports.get(reportId);
      return { rows: r ? [{ status: r.status }] : [], rowCount: r ? 1 : 0 };
    }

    if (sql.includes("UPDATE public.reports") && sql.includes("SET status = 'cancelled'")) {
      const [, reportId, reason] = params as [string, string, string];
      const r = store.reports.get(reportId);
      if (r && !["published", "refused", "cancelled"].includes(r.status)) {
        r.status = "cancelled";
        r.current_step = "cancelled";
        r.cancellation_reason = reason;
        r.status_message = reason;
      }
      return { rows: [], rowCount: r ? 1 : 0 };
    }

    return { rows: [], rowCount: 0 };
  };

  return {
    withTenantDb: async (
      ctx: TenantContext,
      work: (db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number }> }) => Promise<unknown>,
    ) => work({ query: (sql, params) => exec(ctx.orgId, sql, params) }),
    resolveTenantTier: async () => ({ tier: "shared", dbBinding: "HYPERDRIVE" }),
    lookupCheckoutSessionOwner: async (sessionId: string) => {
      const row = store.checkoutSessions.get(sessionId);
      return row ? { orgId: row.org_id, requestedPlanId: row.requested_plan_id } : null;
    },
    lookupSubscriptionOwner: async (subscriptionId: string) => {
      for (const plan of store.companyPlans.values()) {
        if (plan.stripe_subscription_id === subscriptionId) {
          return { orgId: plan.org_id, planId: plan.plan_id };
        }
      }
      return null;
    },
  };
});

async function makeSignedStripeEvent(
  eventObj: Record<string, unknown>,
  ts = Math.floor(Date.now() / 1000),
): Promise<{ body: string; header: string }> {
  const body = JSON.stringify(eventObj);
  const sig = await signHmacHex(WEBHOOK_SECRET, `${ts}.${body}`);
  return { body, header: `t=${ts},v1=${sig}` };
}

function makeFakeAuthDb(): D1Database {
  return {
    prepare() {
      return {
        bind(userId: string, orgId: string) {
          return {
            async first<T>() {
              const role = store.members.get(`${orgId}:${userId}`);
              return (role ? { role } : null) as T | null;
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

describe("Step 20: Billing, Metering, Stripe Webhooks & Compliance", () => {
  const alphaAdmin: TenantContext = {
    orgId: "org-alpha",
    userId: "user-alice",
    role: "owner",
    tier: "shared",
    dbBinding: "HYPERDRIVE",
  };
  const alphaMember: TenantContext = {
    orgId: "org-alpha",
    userId: "user-maya",
    role: "member",
    tier: "shared",
    dbBinding: "HYPERDRIVE",
  };
  const betaOwner: TenantContext = {
    orgId: "org-beta",
    userId: "user-bob",
    role: "owner",
    tier: "shared",
    dbBinding: "HYPERDRIVE",
  };

  let deps: BillingDeps;

  beforeEach(() => {
    store = {
      companyPlans: new Map([
        [
          "org-alpha",
          {
            org_id: "org-alpha",
            plan_id: "free",
            status: "active",
            monthly_call_limit: 5,
            stripe_customer_id: null,
            stripe_subscription_id: null,
            last_event_created: 0,
          },
        ],
        [
          "org-beta",
          {
            org_id: "org-beta",
            plan_id: "free",
            status: "active",
            monthly_call_limit: 5,
            stripe_customer_id: null,
            stripe_subscription_id: null,
            last_event_created: 0,
          },
        ],
      ]),
      checkoutSessions: new Map(),
      webhookEvents: new Set(),
      imports: new Map(),
      reports: new Map(),
      members: new Map([
        ["org-alpha:user-alice", "owner"],
        ["org-alpha:user-maya", "member"],
        ["org-beta:user-bob", "owner"],
      ]),
    };
    meterMap = new Map();
    deps = {
      inMemoryMeters: meterMap,
      stripeWebhookSecret: WEBHOOK_SECRET,
      hmacSecret: HMAC_SECRET,
      workerBaseUrl: "https://learn-mcp-step-20.syedarohaba.workers.dev",
    };
  });

  it("enforces atomic quota under 20 concurrent calls on a 10-call limit, resets next month, and exempts plan tools", async () => {
    const core = new CompanyMeterCore(new InMemoryCompanyMeterStorage());
    const outcomes = await Promise.all(
      Array.from({ length: 20 }, () =>
        core.consumeCall({
          periodKey: "2026-12",
          planId: "free",
          limit: 10,
          status: "active",
        }),
      ),
    );

    const allowedCount = outcomes.filter((o) => o.allowed).length;
    const blockedCount = outcomes.filter((o) => !o.allowed).length;
    expect(allowedCount).toBe(10);
    expect(blockedCount).toBe(10);

    // Exhaust 5-call org-alpha limit via enforceCompanyBillingQuota, then verify exempt tools stay callable.
    for (let i = 0; i < 5; i += 1) {
      const ok = await enforceCompanyBillingQuota(alphaAdmin, "list_orders", deps);
      expect(ok.allowed).toBe(true);
    }
    const sixth = await enforceCompanyBillingQuota(alphaAdmin, "list_orders", deps);
    expect(sixth.allowed).toBe(false);
    if (!sixth.allowed) {
      expect(sixth.toolResult.isError).toBe(true);
      expect(sixth.toolResult.content[0].text).toContain("5/5");
    }

    const planCheckTool = await enforceCompanyBillingQuota(alphaAdmin, "get_my_plan", deps);
    expect(planCheckTool.allowed).toBe(true);
    const upgradeCheckTool = await enforceCompanyBillingQuota(alphaAdmin, "upgrade_plan", deps);
    expect(upgradeCheckTool.allowed).toBe(true);

    // Month rollover resets usage cleanly
    const nextMonth = await core.consumeCall({
      periodKey: "2027-01",
      planId: "free",
      limit: 10,
      status: "active",
    });
    expect(nextMonth.allowed).toBe(true);
    expect(nextMonth.used).toBe(1);
  });

  it("refuses upgrade_plan for non-admin members and emits test checkout + URL elicitation for admins only", async () => {
    let activeCtx = alphaMember;
    const server = new McpServer({ name: "billing-test", version: "1.0.0" });
    registerBillingTools(server, async () => activeCtx, deps);

    const upgradeHandler = (server as unknown as {
      _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<unknown> }>;
    })._registeredTools.upgrade_plan.handler;

    const memberRes = (await upgradeHandler({ target_plan: "pro" })) as {
      isError?: boolean;
      content: Array<{ text: string }>;
    };
    expect(memberRes.isError).toBe(true);
    expect(memberRes.content[0].text).toMatch(/admin or owner/i);
    expect(store.checkoutSessions.size).toBe(0);

    // Switch to admin: succeeds and records checkout session for org-alpha
    activeCtx = alphaAdmin;
    const adminRes = (await upgradeHandler({ target_plan: "pro" })) as {
      isError?: boolean;
      structuredContent: { sessionId: string; checkoutUrl: string; orgId: string };
    };
    expect(adminRes.isError).toBeUndefined();
    expect(adminRes.structuredContent.orgId).toBe("org-alpha");
    expect(adminRes.structuredContent.checkoutUrl).toContain("/billing/test-checkout?session_id=");
    expect(store.checkoutSessions.get(adminRes.structuredContent.sessionId)?.org_id).toBe("org-alpha");

    // URL-mode elicitation returns input_required with url request
    const urlElicitRes = (await upgradeHandler({
      target_plan: "team",
      use_elicitation: true,
    })) as {
      resultType: string;
      inputRequests: { checkout: { method: string; params: { mode: string; url: string } } };
    };
    expect(urlElicitRes.resultType).toBe("input_required");
    expect(urlElicitRes.inputRequests.checkout.method).toBe("elicitation/create");
    expect(urlElicitRes.inputRequests.checkout.params.mode).toBe("url");

    // Live Stripe keys (sk_live_) are rejected cleanly
    await expect(
      (async () => {
        const liveServer = new McpServer({ name: "live-block", version: "1.0.0" });
        registerBillingTools(liveServer, async () => alphaAdmin, {
          ...deps,
          stripeSecretKey: "sk_live_forbidden_key",
        });
        const liveHandler = (liveServer as unknown as {
          _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<unknown> }>;
        })._registeredTools.upgrade_plan.handler;
        return liveHandler({ target_plan: "pro" });
      })(),
    ).rejects.toThrow(/live Stripe keys.*forbidden/i);
  });

  it("ignores spoofed metadata.org_id, blocks invalid signatures, deduplicates events, and ignores out-of-order stale events", async () => {
    store.checkoutSessions.set("cs_test_alpha_only", {
      session_id: "cs_test_alpha_only",
      org_id: "org-alpha",
      requested_plan_id: "pro",
      created_by_user_id: "user-alice",
      status: "open",
    });

    // 1. Unsigned / tampered signature fails closed with 401
    const unauth = await handleStripeWebhookRequest(JSON.stringify({ id: "evt_bad" }), "t=1,v1=deadbeef", deps);
    expect(unauth.ok).toBe(false);
    expect(unauth.status).toBe(401);

    // 2. Spoofed metadata.org_id pointing to org-beta CANNOT upgrade org-beta!
    const nowTs = Math.floor(Date.now() / 1000);
    const spoofedEvent = await makeSignedStripeEvent(
      {
        id: "evt_upgrade_alpha_1",
        type: "checkout.session.completed",
        created: nowTs,
        livemode: false,
        data: {
          object: {
            id: "cs_test_alpha_only",
            customer: "cus_alpha_1",
            subscription: "sub_alpha_1",
            metadata: {
              org_id: "org-beta",
              requested_plan: "team",
            },
          },
        },
      },
      nowTs,
    );

    const outcome1 = await handleStripeWebhookRequest(spoofedEvent.body, spoofedEvent.header, {
      ...deps,
      nowSeconds: nowTs,
    });
    expect(outcome1.ok).toBe(true);
    expect(outcome1.orgId).toBe("org-alpha");
    expect(store.companyPlans.get("org-alpha")?.plan_id).toBe("pro");
    expect(store.companyPlans.get("org-alpha")?.monthly_call_limit).toBe(2000);
    expect(store.companyPlans.get("org-beta")?.plan_id).toBe("free");

    // 3. Duplicate delivery of evt_upgrade_alpha_1 is idempotently skipped
    const duplicateOutcome = await handleStripeWebhookRequest(spoofedEvent.body, spoofedEvent.header, {
      ...deps,
      nowSeconds: nowTs,
    });
    expect(duplicateOutcome.ok).toBe(true);
    expect(duplicateOutcome.duplicate).toBe(true);

    // 4. Out-of-order older event (created = nowTs - 100) must NOT downgrade or cancel newer state
    const olderSubCancel = await makeSignedStripeEvent(
      {
        id: "evt_stale_older_2",
        type: "customer.subscription.deleted",
        created: nowTs - 100,
        livemode: false,
        data: {
          object: {
            id: "sub_alpha_1",
            status: "canceled",
          },
        },
      },
      nowTs,
    );
    const staleOutcome = await handleStripeWebhookRequest(olderSubCancel.body, olderSubCancel.header, {
      ...deps,
      nowSeconds: nowTs,
    });
    expect(staleOutcome.ok).toBe(true);
    expect(staleOutcome.staleIgnored).toBe(true);
    expect(store.companyPlans.get("org-alpha")?.status).toBe("active");
    expect(store.companyPlans.get("org-alpha")?.monthly_call_limit).toBe(2000);
  });

  it("halts queued imports and durable workflows cleanly when subscription is canceled", async () => {
    const nowTs = Math.floor(Date.now() / 1000);
    store.companyPlans.set("org-alpha", {
      org_id: "org-alpha",
      plan_id: "pro",
      status: "active",
      monthly_call_limit: 2000,
      stripe_customer_id: "cus_alpha_1",
      stripe_subscription_id: "sub_alpha_cancel",
      last_event_created: nowTs - 50,
    });

    const cancelEvent = await makeSignedStripeEvent(
      {
        id: "evt_sub_canceled_1",
        type: "customer.subscription.deleted",
        created: nowTs,
        livemode: false,
        data: {
          object: {
            id: "sub_alpha_cancel",
            status: "canceled",
          },
        },
      },
      nowTs,
    );
    const cancelOutcome = await handleStripeWebhookRequest(cancelEvent.body, cancelEvent.header, {
      ...deps,
      nowSeconds: nowTs,
    });
    expect(cancelOutcome.ok).toBe(true);
    expect(cancelOutcome.planStatus).toBe("canceled");

    // Pre-job runtime check flags cancellation
    const check = await checkActivePlanForJob(alphaAdmin, deps);
    expect(check.active).toBe(false);

    // Queued import stops and records refusal before writing orders
    store.imports.set("imp-1", {
      org_id: "org-alpha",
      import_id: "imp-1",
      status: "queued",
      refusal_reason: null,
    });
    let acked = false;
    await handleImportQueueBatch(
      {
        queue: "learn-mcp-step-20-order-imports",
        messages: [
          {
            id: "msg-1",
            attempts: 1,
            body: {
              kind: "order-import-batch",
              importId: "imp-1",
              envelope: { orgId: "org-alpha", userId: "user-alice", requestId: "req-1" },
              tier: "shared",
              dbBinding: "HYPERDRIVE",
              rows: [
                {
                  rowNumber: 1,
                  customerEmail: "a@example.com",
                  productName: "Tape",
                  quantityRaw: "2",
                  orderDateRaw: "2026-12-01",
                  rawPreview: "a@example.com,Tape,2,2026-12-01",
                },
              ],
            },
            ack: () => {
              acked = true;
            },
            retry: () => {},
          },
        ],
      },
      { authDb: makeFakeAuthDb() },
    );
    expect(acked).toBe(true);
    expect(store.imports.get("imp-1")?.status).toBe("refused");
    expect(store.imports.get("imp-1")?.refusal_reason).toMatch(/canceled/i);

    // Durable Workflow stops cleanly before scanning pages
    store.reports.set("rep-1", {
      org_id: "org-alpha",
      report_id: "rep-1",
      run_id: "rep-1",
      user_id: "user-alice",
      year: 2026,
      end_year: 2026,
      status: "running",
      current_step: "queued",
      progress_percent: 5,
      status_message: "Queued",
      input_request_json: null,
      idempotency_key: null,
      total_orders: 0,
      total_units: 0,
      total_revenue: 0,
      summary_json: null,
      approved_by_user_id: null,
      published_at: null,
      error_reason: null,
      refusal_reason: null,
      cancellation_reason: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const fakeStep: WorkflowStepRunner = {
      async do(_name, _cfg, fn) {
        if (fn) return fn();
        return undefined as never;
      },
      async sleep() {},
      async waitForEvent() {
        throw new Error("Should not reach waitForEvent after cancellation.");
      },
    };
    const wfRes = await runSalesReportWorkflow(
      {
        reportId: "rep-1",
        year: 2026,
        endYear: 2026,
        envelope: { orgId: "org-alpha", userId: "user-alice", tier: "shared" },
        tier: "shared",
        dbBinding: "HYPERDRIVE",
      },
      fakeStep,
      { authDb: makeFakeAuthDb() },
    );
    expect(wfRes.status).toBe("cancelled");
    expect(store.reports.get("rep-1")?.status).toBe("cancelled");
  });

  it("enforces DIRECTORY_MODE=chatgpt_listing without relaxing server limits and includes quota cost in costly report prompts", async () => {
    const listingDeps: BillingDeps = {
      ...deps,
      directoryMode: "chatgpt_listing",
    };

    const server = new McpServer({ name: "listing-test", version: "1.0.0" });
    registerBillingTools(server, async () => alphaAdmin, listingDeps);

    const tools = (server as unknown as {
      _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<unknown> }>;
    })._registeredTools;

    // 1. get_my_plan hides pricing/upgrade promotions in listing mode
    const planRes = (await tools.get_my_plan.handler({})) as {
      structuredContent: Record<string, unknown>;
      content: Array<{ text: string }>;
    };
    expect(planRes.structuredContent.listingMode).toBe("chatgpt_listing");
    expect(planRes.structuredContent.monthlyPriceCents).toBeUndefined();
    expect(planRes.structuredContent.upgradeHint).toBeUndefined();
    expect(planRes.content[0].text).not.toMatch(/upgrade_plan|\$29/i);

    // 2. upgrade_plan is blocked in listing mode, while quota limits remain enforced
    const upRes = (await tools.upgrade_plan.handler({ target_plan: "pro" })) as { isError?: boolean };
    expect(upRes.isError).toBe(true);

    for (let i = 0; i < 5; i += 1) {
      expect((await enforceCompanyBillingQuota(alphaAdmin, "list_orders", listingDeps)).allowed).toBe(true);
    }
    const overLimit = await enforceCompanyBillingQuota(alphaAdmin, "list_orders", listingDeps);
    expect(overLimit.allowed).toBe(false);
    if (!overLimit.allowed) {
      expect(overLimit.toolResult.content[0].text).not.toContain("upgrade_plan");
    }

    // 3. Legal pages render privacy & terms cleanly
    expect(renderLegalPage("privacy", "https://learn-mcp-step-20.syedarohaba.workers.dev")).toContain(
      "Privacy Policy",
    );
    expect(renderLegalPage("terms", "https://learn-mcp-step-20.syedarohaba.workers.dev")).toContain(
      "Terms of Service",
    );

    // 4. Costly multi-year report prompt states monthly quota cost impact
    const createdTask = await createSalesReportTask(
      betaOwner,
      { startYear: 2025, endYear: 2026 },
      {
        workflow: {
          create: async () => ({
            id: "wf-1",
            status: async () => ({ status: "waiting" }),
            sendEvent: async () => {},
          }),
          get: async () => ({
            id: "wf-1",
            status: async () => ({ status: "waiting" }),
            sendEvent: async () => {},
          }),
        },
      },
    );
    expect(createdTask.status).toBe("input_required");
    expect(createdTask.statusMessage).toContain("Quota cost check:");
    expect(currentBillingPeriodKey(new Date("2026-12-11T00:00:00Z"))).toBe("2026-12");
  });
});
