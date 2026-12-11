import * as z from "zod/v4";
import { inputRequired, McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { PLAN_STATUS_HTML } from "./generated/widgets";
import {
  CompanyMeterCore,
  InMemoryCompanyMeterStorage,
  type ConsumeQuotaResult,
  type PlanStatusValue,
} from "./companyMeter";
import {
  createDestructiveStateCodec,
  emitAuditLog,
  redactSecrets,
  type AuditSink,
  type DestructiveCodecBundle,
} from "./security";
import { assertAdmin, TenantAccessError, tenantObjectName, type TenantContext } from "./tenant";
import {
  lookupCheckoutSessionOwner,
  lookupSubscriptionOwner,
  resolveTenantTier,
  withTenantDb,
  type HyperdriveBindings,
} from "./tenantRouter";

export const PLAN_STATUS_URI = "ui://stockroom/plan-status.html";

export type PlanId = "free" | "pro" | "team";
export type DirectoryMode = "default" | "chatgpt_listing";

export interface PlanDefinition {
  planId: PlanId;
  displayName: string;
  monthlyPriceCents: number;
  monthlyCallLimit: number;
  maxReportYears: number;
  stripePriceLookupKey: string;
}

export const PLANS: Record<PlanId, PlanDefinition> = {
  free: {
    planId: "free",
    displayName: "Starter Free",
    monthlyPriceCents: 0,
    monthlyCallLimit: 5,
    maxReportYears: 1,
    stripePriceLookupKey: "stockroom_free_monthly",
  },
  pro: {
    planId: "pro",
    displayName: "Growth Pro",
    monthlyPriceCents: 2900,
    monthlyCallLimit: 2000,
    maxReportYears: 5,
    stripePriceLookupKey: "stockroom_pro_monthly",
  },
  team: {
    planId: "team",
    displayName: "Scale Team",
    monthlyPriceCents: 9900,
    monthlyCallLimit: 10000,
    maxReportYears: 20,
    stripePriceLookupKey: "stockroom_team_monthly",
  },
};

export const EXEMPT_METER_TOOLS = new Set([
  "get_my_plan",
  "upgrade_plan",
  "list_my_companies",
]);

export interface CompanyPlanSnapshot {
  orgId: string;
  planId: PlanId;
  displayName: string;
  monthlyPriceCents: number;
  monthlyCallLimit: number;
  maxReportYears: number;
  status: PlanStatusValue;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastEventCreated: number;
}

export interface BillingDeps {
  authDb?: D1Database;
  kv?: KVNamespace;
  companyMeter?: DurableObjectNamespace;
  inMemoryMeters?: Map<string, CompanyMeterCore>;
  hyperdriveBindings?: HyperdriveBindings;
  stripeSecretKey?: string;
  stripeWebhookSecret?: string;
  hmacSecret?: string;
  workerBaseUrl?: string;
  directoryMode?: string;
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
  fetchFn?: typeof fetch;
}

export function normalizeDirectoryMode(mode?: string): DirectoryMode {
  return String(mode ?? "").trim().toLowerCase() === "chatgpt_listing"
    ? "chatgpt_listing"
    : "default";
}

export function currentBillingPeriodKey(now = new Date()): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function getPlanDefinition(planId: string): PlanDefinition {
  if (planId === "pro" || planId === "team" || planId === "free") {
    return PLANS[planId];
  }
  return PLANS.free;
}

function getMeterStubOrCore(
  ctx: Pick<TenantContext, "orgId">,
  deps: BillingDeps,
): { stub?: DurableObjectStub; core?: CompanyMeterCore } {
  const objectName = tenantObjectName({ orgId: ctx.orgId, userId: "system" }, "org");
  if (deps.companyMeter) {
    return { stub: deps.companyMeter.get(deps.companyMeter.idFromName(objectName)) };
  }
  if (deps.inMemoryMeters) {
    let core = deps.inMemoryMeters.get(objectName);
    if (!core) {
      core = new CompanyMeterCore(new InMemoryCompanyMeterStorage());
      deps.inMemoryMeters.set(objectName, core);
    }
    return { core };
  }
  throw new Error("COMPANY_METER Durable Object binding is not configured.");
}

async function callMeterEndpoint<T>(
  ctx: Pick<TenantContext, "orgId">,
  deps: BillingDeps,
  action: "usage" | "sync" | "consume",
  payload: Record<string, unknown>,
): Promise<T> {
  const target = getMeterStubOrCore(ctx, deps);
  if (target.core) {
    if (action === "usage") {
      return (await target.core.getUsage(payload as { periodKey: string })) as T;
    }
    if (action === "sync") {
      return (await target.core.syncPlan(
        payload as { periodKey: string; planId: string; limit: number; status: PlanStatusValue },
      )) as T;
    }
    return (await target.core.consumeCall(
      payload as { periodKey: string; planId: string; limit: number; status: PlanStatusValue },
    )) as T;
  }

  const res = await target.stub!.fetch(`https://company-meter.internal/${action}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`CompanyMeter DO ${action} failed with HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function getCompanyPlanFromDb(
  ctx: TenantContext,
  deps: BillingDeps = {},
): Promise<CompanyPlanSnapshot> {
  return withTenantDb(
    ctx,
    async (db) => {
      const res = await db.query<{
        plan_id: string;
        status: PlanStatusValue;
        monthly_call_limit: number;
        stripe_customer_id: string | null;
        stripe_subscription_id: string | null;
        last_event_created: string | number;
      }>(
        `SELECT plan_id, status, monthly_call_limit, stripe_customer_id, stripe_subscription_id, last_event_created
         FROM public.company_plans
         WHERE org_id = $1
         LIMIT 1`,
        [ctx.orgId],
      );

      const row = res.rows[0];
      if (!row) {
        const def = PLANS.free;
        return {
          orgId: ctx.orgId,
          planId: def.planId,
          displayName: def.displayName,
          monthlyPriceCents: def.monthlyPriceCents,
          monthlyCallLimit: def.monthlyCallLimit,
          maxReportYears: def.maxReportYears,
          status: "active",
          stripeCustomerId: null,
          stripeSubscriptionId: null,
          lastEventCreated: 0,
        };
      }

      const def = getPlanDefinition(row.plan_id);
      return {
        orgId: ctx.orgId,
        planId: def.planId,
        displayName: def.displayName,
        monthlyPriceCents: def.monthlyPriceCents,
        monthlyCallLimit: Number(row.monthly_call_limit ?? def.monthlyCallLimit),
        maxReportYears: def.maxReportYears,
        status: row.status,
        stripeCustomerId: row.stripe_customer_id,
        stripeSubscriptionId: row.stripe_subscription_id,
        lastEventCreated: Number(row.last_event_created ?? 0),
      };
    },
    deps.hyperdriveBindings,
  );
}

export async function checkActivePlanForJob(
  ctx: TenantContext,
  deps: BillingDeps = {},
): Promise<{ active: true; plan: CompanyPlanSnapshot } | { active: false; reason: string; plan: CompanyPlanSnapshot }> {
  const plan = await getCompanyPlanFromDb(ctx, deps);
  if (plan.status === "canceled") {
    return {
      active: false,
      reason: "Work halted: company subscription is canceled. Renew or reactivate a plan before resuming.",
      plan,
    };
  }
  return { active: true, plan };
}

export async function enforceCompanyBillingQuota(
  ctx: TenantContext,
  toolName: string,
  deps: BillingDeps = {},
): Promise<
  | { allowed: true; meter: ConsumeQuotaResult; plan: CompanyPlanSnapshot }
  | {
      allowed: false;
      meter: ConsumeQuotaResult;
      plan: CompanyPlanSnapshot;
      toolResult: {
        isError: true;
        structuredContent: Record<string, unknown>;
        content: Array<{ type: "text"; text: string }>;
      };
    }
> {
  const plan = await getCompanyPlanFromDb(ctx, deps);
  const periodKey = currentBillingPeriodKey();
  const mode = normalizeDirectoryMode(deps.directoryMode);

  if (EXEMPT_METER_TOOLS.has(toolName)) {
    const usage = await callMeterEndpoint<{
      periodKey: string;
      used: number;
      limit: number;
      planId: string;
      status: PlanStatusValue;
    }>(ctx, deps, "usage", {
      periodKey,
      planId: plan.planId,
      limit: plan.monthlyCallLimit,
      status: plan.status,
    });
    return {
      allowed: true,
      plan,
      meter: {
        allowed: true,
        periodKey: usage.periodKey,
        planId: usage.planId,
        status: usage.status,
        used: usage.used,
        limit: usage.limit,
        remaining: Math.max(0, usage.limit - usage.used),
      },
    };
  }

  const meter = await callMeterEndpoint<ConsumeQuotaResult>(ctx, deps, "consume", {
    periodKey,
    planId: plan.planId,
    limit: plan.monthlyCallLimit,
    status: plan.status,
  });

  if (meter.allowed) {
    return { allowed: true, meter, plan };
  }

  const isCanceled = meter.reason === "plan_canceled";
  const nextStep =
    mode === "chatgpt_listing"
      ? "Wait for the next monthly reset on the 1st of next month (UTC), or have a company admin review account status on the Stockroom web portal."
      : ctx.role === "owner" || ctx.role === "admin"
        ? "Call `upgrade_plan` to switch to Pro ($29/mo, 2,000 calls) or Team ($99/mo, 10,000 calls), or call `get_my_plan` to check usage."
        : "Ask a company admin or owner to run `upgrade_plan`, or wait until the next monthly UTC reset.";

  const friendlyMessage = isCanceled
    ? `Monthly tool execution is paused because company "${ctx.orgId}" has a canceled subscription. ${nextStep}`
    : `Monthly limit reached for ${plan.displayName} (${meter.used}/${meter.limit} tool calls used in ${periodKey}). ${nextStep}`;

  return {
    allowed: false,
    meter,
    plan,
    toolResult: {
      isError: true,
      structuredContent: {
        error: isCanceled ? "subscription_canceled" : "monthly_limit_exceeded",
        orgId: ctx.orgId,
        planId: plan.planId,
        used: meter.used,
        limit: meter.limit,
        remaining: 0,
        periodKey,
        listingMode: mode,
        message: friendlyMessage,
      },
      content: [{ type: "text", text: friendlyMessage }],
    },
  };
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function signHmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message));
  return toHex(sig);
}

/**
 * Verifies a Stripe-Signature header (`t=<unix>,v1=<hex>`) with constant-time compare
 * and replay tolerance window (default 300s).
 */
export async function verifyStripeWebhookSignature(
  rawBody: string,
  sigHeader: string | null,
  webhookSecret: string,
  options: { nowSeconds?: number; toleranceSeconds?: number } = {},
): Promise<{ ok: true; timestamp: number } | { ok: false; error: string }> {
  if (!webhookSecret || webhookSecret.length < 12) {
    return { ok: false, error: "Stripe webhook secret is not configured." };
  }
  if (!sigHeader) {
    return { ok: false, error: "Missing Stripe-Signature header." };
  }

  let timestamp = 0;
  const signatures: string[] = [];
  for (const part of sigHeader.split(",")) {
    const [k, ...rest] = part.trim().split("=");
    const v = rest.join("=").trim();
    if (k === "t") {
      timestamp = Number(v);
    } else if (k === "v1" && /^[a-f0-9]{64}$/i.test(v)) {
      signatures.push(v.toLowerCase());
    }
  }

  if (!Number.isFinite(timestamp) || timestamp <= 0 || signatures.length === 0) {
    return { ok: false, error: "Malformed Stripe-Signature header." };
  }

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  if (Math.abs(now - timestamp) > tolerance) {
    return { ok: false, error: "Stripe webhook timestamp outside tolerance window." };
  }

  const expected = await signHmacHex(webhookSecret, `${timestamp}.${rawBody}`);
  const matched = signatures.some((sig) => timingSafeEqualHex(sig, expected));
  if (!matched) {
    return { ok: false, error: "Invalid Stripe webhook signature." };
  }

  return { ok: true, timestamp };
}

export async function signTestCheckoutUrlToken(
  sessionId: string,
  orgId: string,
  planId: PlanId,
  secret: string,
): Promise<string> {
  return signHmacHex(secret, `checkout:${sessionId}:${orgId}:${planId}`);
}

export async function createCheckoutSessionForCompany(
  ctx: TenantContext,
  targetPlan: "pro" | "team",
  deps: BillingDeps = {},
): Promise<{
  sessionId: string;
  checkoutUrl: string;
  planId: PlanId;
  mode: "stripe_test_api" | "worker_test_simulator";
}> {
  assertAdmin(ctx);

  const stripeSecret = (deps.stripeSecretKey ?? "").trim();
  if (stripeSecret.startsWith("sk_live_")) {
    throw new TenantAccessError(
      "Refused: live Stripe keys (sk_live_) are forbidden in bootcamp Step 20. Use test mode (sk_test_) only.",
      400,
    );
  }

  const baseUrl = (deps.workerBaseUrl ?? "https://learn-mcp-step-20.syedarohaba.workers.dev").replace(
    /\/$/,
    "",
  );
  const plan = PLANS[targetPlan];
  let sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "")}`;
  let checkoutUrl = "";
  let mode: "stripe_test_api" | "worker_test_simulator" = "worker_test_simulator";

  if (stripeSecret.startsWith("sk_test_")) {
    const fetchImpl = deps.fetchFn ?? fetch;
    const form = new URLSearchParams();
    form.set("mode", "subscription");
    form.set("success_url", `${baseUrl}/dashboard?checkout=success&session_id={CHECKOUT_SESSION_ID}`);
    form.set("cancel_url", `${baseUrl}/dashboard?checkout=cancelled`);
    form.set("client_reference_id", ctx.orgId);
    form.set("metadata[org_id]", ctx.orgId);
    form.set("metadata[requested_plan]", targetPlan);
    form.set("line_items[0][quantity]", "1");
    form.set("line_items[0][price_data][currency]", "usd");
    form.set("line_items[0][price_data][unit_amount]", String(plan.monthlyPriceCents));
    form.set("line_items[0][price_data][recurring][interval]", "month");
    form.set("line_items[0][price_data][product_data][name]", `Stockroom ${plan.displayName}`);
    form.set("subscription_data[metadata][org_id]", ctx.orgId);
    form.set("subscription_data[metadata][plan_id]", targetPlan);

    const stripeRes = await fetchImpl("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${stripeSecret}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (!stripeRes.ok) {
      const detail = await stripeRes.text();
      throw new Error(`Stripe Checkout test session failed (${stripeRes.status}): ${redactSecrets(detail).slice(0, 180)}`);
    }
    const parsed = (await stripeRes.json()) as { id?: string; url?: string };
    if (!parsed.id || !parsed.url) {
      throw new Error("Stripe Checkout response missed session id or url.");
    }
    sessionId = parsed.id;
    checkoutUrl = parsed.url;
    mode = "stripe_test_api";
  } else {
    const hmacKey = deps.hmacSecret || deps.stripeWebhookSecret || "step-20-dev-hmac-secret-32-bytes-minimum";
    const sig = await signTestCheckoutUrlToken(sessionId, ctx.orgId, targetPlan, hmacKey);
    checkoutUrl = `${baseUrl}/billing/test-checkout?session_id=${encodeURIComponent(sessionId)}&plan=${encodeURIComponent(targetPlan)}&sig=${encodeURIComponent(sig)}`;
  }

  await withTenantDb(
    ctx,
    async (db) => {
      await db.query(
        `INSERT INTO public.billing_checkout_sessions
           (session_id, org_id, requested_plan_id, created_by_user_id, status)
         VALUES ($1, $2, $3, $4, 'open')`,
        [sessionId, ctx.orgId, targetPlan, ctx.userId],
      );
    },
    deps.hyperdriveBindings,
  );

  return {
    sessionId,
    checkoutUrl,
    planId: targetPlan,
    mode,
  };
}

export interface StripeWebhookOutcome {
  ok: boolean;
  status: number;
  orgId?: string;
  eventId?: string;
  eventType?: string;
  planId?: PlanId;
  planStatus?: PlanStatusValue;
  duplicate?: boolean;
  staleIgnored?: boolean;
  error?: string;
}

/**
 * Handles signed Stripe webhook events safely:
 * - Verifies `Stripe-Signature` HMAC before trusting payload bytes
 * - Never trusts caller/webhook `metadata.org_id`; looks up owning org in DB
 * - Deduplicates repeated event deliveries (`stripe_webhook_events`)
 * - Ignores out-of-order events older than `last_event_created`
 * - Immediately syncs `CompanyMeter` Durable Object so limits update right away.
 */
export async function handleStripeWebhookRequest(
  rawBody: string,
  sigHeader: string | null,
  deps: BillingDeps & { nowSeconds?: number } = {},
): Promise<StripeWebhookOutcome> {
  const sigCheck = await verifyStripeWebhookSignature(
    rawBody,
    sigHeader,
    deps.stripeWebhookSecret ?? "",
    { nowSeconds: deps.nowSeconds },
  );
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.error };
  }

  let event: {
    id?: string;
    type?: string;
    created?: number;
    livemode?: boolean;
    data?: {
      object?: {
        id?: string;
        customer?: string;
        subscription?: string;
        status?: string;
        metadata?: Record<string, string>;
      };
    };
  };
  try {
    event = JSON.parse(rawBody) as typeof event;
  } catch {
    return { ok: false, status: 400, error: "Invalid Stripe webhook JSON." };
  }

  if (event.livemode === true) {
    return { ok: false, status: 400, error: "Live-mode Stripe events are rejected in test environment." };
  }

  const eventId = String(event.id ?? "").trim();
  const eventType = String(event.type ?? "").trim();
  const eventCreated = Number(event.created ?? 0);
  const obj = event.data?.object ?? {};

  if (!eventId || !eventType || !Number.isFinite(eventCreated) || eventCreated <= 0) {
    return { ok: false, status: 400, error: "Malformed Stripe event envelope." };
  }

  let resolvedOrgId: string | null = null;
  let targetPlanId: PlanId = "free";
  let targetStatus: PlanStatusValue = "active";
  let sessionIdToComplete: string | null = null;
  let subscriptionId: string | null = null;
  const customerId = obj.customer ? String(obj.customer) : null;

  if (eventType === "checkout.session.completed") {
    const sessionId = String(obj.id ?? "").trim();
    if (!sessionId) {
      return { ok: false, status: 400, error: "Missing checkout session ID." };
    }
    const owner = await lookupCheckoutSessionOwner(sessionId, deps.hyperdriveBindings);
    if (!owner) {
      return { ok: false, status: 404, error: "Unknown checkout session; ignoring event." };
    }
    // Strictly bind to the org stored when createCheckoutSessionForCompany created the session — never obj.metadata.org_id.
    resolvedOrgId = owner.orgId;
    targetPlanId = getPlanDefinition(owner.requestedPlanId).planId;
    targetStatus = "active";
    sessionIdToComplete = sessionId;
    subscriptionId = obj.subscription ? String(obj.subscription) : `sub_test_${sessionId.slice(-16)}`;
  } else if (
    eventType === "customer.subscription.updated" ||
    eventType === "customer.subscription.deleted"
  ) {
    const subId = String(obj.id ?? "").trim();
    if (!subId) {
      return { ok: false, status: 400, error: "Missing subscription ID." };
    }
    const owner = await lookupSubscriptionOwner(subId, deps.hyperdriveBindings);
    if (!owner) {
      return { ok: false, status: 404, error: "Unknown subscription; ignoring event." };
    }
    resolvedOrgId = owner.orgId;
    subscriptionId = subId;
    if (eventType === "customer.subscription.deleted" || obj.status === "canceled") {
      targetPlanId = getPlanDefinition(owner.planId).planId;
      targetStatus = "canceled";
    } else if (obj.status === "past_due" || obj.status === "unpaid") {
      targetPlanId = getPlanDefinition(owner.planId).planId;
      targetStatus = "past_due";
    } else {
      targetPlanId = getPlanDefinition(owner.planId).planId;
      targetStatus = "active";
    }
  } else {
    return {
      ok: true,
      status: 200,
      eventId,
      eventType,
    };
  }

  let tier = { tier: "shared" as const, dbBinding: "HYPERDRIVE" as const };
  if (deps.kv) {
    const resolvedTier = await resolveTenantTier(resolvedOrgId, {
      kv: deps.kv,
      hyperdriveBindings: deps.hyperdriveBindings,
    });
    tier = resolvedTier as typeof tier;
  }

  const webhookCtx: TenantContext = {
    orgId: resolvedOrgId,
    userId: "stripe-webhook",
    role: "owner",
    tier: tier.tier,
    dbBinding: tier.dbBinding,
  };

  const targetDef = PLANS[targetPlanId];

  const txOutcome = await withTenantDb(
    webhookCtx,
    async (db) => {
      const inserted = await db.query<{ event_id: string }>(
        `INSERT INTO public.stripe_webhook_events (org_id, event_id, event_type, event_created)
         VALUES ($1, $2, $3, $4::bigint)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [resolvedOrgId, eventId, eventType, eventCreated],
      );
      if (inserted.rowCount === 0) {
        return { duplicate: true as const, staleIgnored: false as const };
      }

      const existingPlan = await db.query<{ last_event_created: string | number }>(
        `SELECT last_event_created
         FROM public.company_plans
         WHERE org_id = $1
         LIMIT 1
         FOR UPDATE`,
        [resolvedOrgId],
      );

      const previousEventCreated = Number(existingPlan.rows[0]?.last_event_created ?? 0);
      if (previousEventCreated > eventCreated) {
        return { duplicate: false as const, staleIgnored: true as const };
      }

      await db.query(
        `INSERT INTO public.company_plans
           (org_id, plan_id, status, monthly_call_limit, stripe_customer_id, stripe_subscription_id, last_event_created, updated_at)
         VALUES ($1, $2, $3, $4::int, $5, $6, $7::bigint, NOW())
         ON CONFLICT (org_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           status = EXCLUDED.status,
           monthly_call_limit = EXCLUDED.monthly_call_limit,
           stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, public.company_plans.stripe_customer_id),
           stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, public.company_plans.stripe_subscription_id),
           last_event_created = GREATEST(public.company_plans.last_event_created, EXCLUDED.last_event_created),
           updated_at = NOW()`,
        [
          resolvedOrgId,
          targetPlanId,
          targetStatus,
          targetDef.monthlyCallLimit,
          customerId,
          subscriptionId,
          eventCreated,
        ],
      );

      if (sessionIdToComplete) {
        await db.query(
          `UPDATE public.billing_checkout_sessions
           SET status = 'completed'
           WHERE org_id = $1 AND session_id = $2`,
          [resolvedOrgId, sessionIdToComplete],
        );
      }

      return { duplicate: false as const, staleIgnored: false as const };
    },
    deps.hyperdriveBindings,
  );

  if (!txOutcome.duplicate && !txOutcome.staleIgnored) {
    await callMeterEndpoint(
      { orgId: resolvedOrgId },
      deps,
      "sync",
      {
        periodKey: currentBillingPeriodKey(),
        planId: targetPlanId,
        limit: targetDef.monthlyCallLimit,
        status: targetStatus,
      },
    ).catch(() => {
      // Next MCP call will also sync plan limit from company_plans.
    });
  }

  return {
    ok: true,
    status: 200,
    orgId: resolvedOrgId,
    eventId,
    eventType,
    planId: targetPlanId,
    planStatus: targetStatus,
    duplicate: txOutcome.duplicate,
    staleIgnored: txOutcome.staleIgnored,
  };
}

export function renderTestCheckoutHtml(options: {
  sessionId: string;
  planId: PlanId;
  sig: string;
  completed?: boolean;
  error?: string;
}): string {
  const def = PLANS[options.planId];
  const escapedSession = options.sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Stockroom Test-Mode Checkout | Learn MCP</title>
<style>
*{box-sizing:border-box}
body{margin:0;font-family:Arial,sans-serif;background:#f3f7ff;color:#172554;min-height:100vh;display:grid;place-items:center;padding:24px}
.card{background:#fff;width:100%;max-width:480px;padding:34px;border-radius:18px;box-shadow:0 15px 45px #1e40af18}
.badge{display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;background:#dbeafe;color:#1d4ed8}
h1{margin:16px 0 8px;font-size:24px}
p{color:#475569;line-height:1.55}
.summary{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:16px;margin:18px 0}
button{width:100%;padding:14px;background:#2563eb;color:#fff;border:0;border-radius:10px;font-size:16px;font-weight:700;cursor:pointer}
button:hover{background:#1d4ed8}
.err{background:#fef2f2;color:#b91c1c;border:1px solid #fecaca;padding:12px;border-radius:10px;margin-bottom:14px}
.ok{background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;padding:14px;border-radius:10px}
</style>
</head>
<body>
<div class="card">
<span class="badge">TEST MODE ONLY ($0 CHARGE)</span>
<h1>Stockroom ${def.displayName}</h1>
<p>Simulated test-mode Stripe Checkout for Step 20 verification. No real card or payment is collected.</p>
<div class="summary">
<div><strong>Plan:</strong> ${def.displayName} (test list rate $${(def.monthlyPriceCents / 100).toFixed(0)}/mo)</div>
<div><strong>Monthly limit:</strong> ${def.monthlyCallLimit.toLocaleString()} tool calls / month</div>
<div><strong>Session ID:</strong> <code>${escapedSession}</code></div>
</div>
${options.error ? `<div class="err">${options.error}</div>` : ""}
${
  options.completed
    ? `<div class="ok"><strong>Test checkout completed!</strong> Signed webhook delivered. Return to Claude or ChatGPT and run <code>get_my_plan</code> to see your updated quota.</div>`
    : `<form method="POST" action="/billing/test-checkout">
<input type="hidden" name="session_id" value="${escapedSession}">
<input type="hidden" name="plan" value="${options.planId}">
<input type="hidden" name="sig" value="${options.sig.replace(/[^a-f0-9]/gi, "")}">
<button type="submit">Complete Test-Mode Upgrade ($0 charged)</button>
</form>`
}
</div>
</body>
</html>`;
}

export function renderLegalPage(kind: "privacy" | "terms", baseUrl: string): string {
  const title = kind === "privacy" ? "Privacy Policy" : "Terms of Service";
  const body =
    kind === "privacy"
      ? `
<h1>Privacy Policy — Stockroom Sales Assistant</h1>
<p><strong>Effective date:</strong> December 11, 2026 &middot; <strong>Service URL:</strong> <code>${baseUrl}</code></p>
<h2>1. What Data Is Collected</h2>
<ul>
<li><strong>Account &amp; Workspace Identity:</strong> Better Auth user email, display name, organization membership, and role stored in Cloudflare D1.</li>
<li><strong>Company Business Data:</strong> Customers, products, orders, knowledge chunks, reports, and imports stored in isolated PostgreSQL databases protected by forced row-level security (<code>app.current_org_id</code>).</li>
<li><strong>Billing &amp; Usage Metering:</strong> Plan ID, monthly call counts per company Durable Object (<code>org:&lt;orgId&gt;</code>), and Stripe checkout/subscription identifiers. Payment card details are never collected or stored by this server.</li>
</ul>
<h2>2. Tenant Isolation &amp; Security</h2>
<p>Every request resolves company identity exclusively from the signed Better Auth OAuth access token and live D1 membership records. Tools never forward user tokens or secrets to third parties.</p>
<h2>3. Data Retention &amp; Contact</h2>
<p>Audit logs and operational telemetry omit bearer tokens, database credentials, and webhook secrets. Contact your workspace owner or the Panaversity Stockroom administrator for export or deletion requests.</p>`
      : `
<h1>Terms of Service — Stockroom Sales Assistant</h1>
<p><strong>Effective date:</strong> December 11, 2026 &middot; <strong>Service URL:</strong> <code>${baseUrl}</code></p>
<h2>1. Authorized Use &amp; Workspace Roles</h2>
<p>Access is scoped to your authorized Stockroom organization. Company administrators and owners manage workspace settings, members, playbooks, and billing plans.</p>
<h2>2. Usage Quotas &amp; Billing</h2>
<p>Tool calls are metered per company each UTC calendar month. Free-tier companies receive 5 metered tool calls per month; Pro and Team test-mode plans provide 2,000 and 10,000 monthly calls respectively. Plan upgrades occur outside chat on Stripe-hosted Checkout.</p>
<h2>3. Destructive Operations &amp; Warranty</h2>
<p>Irreversible operations (order cancellations, member removals, large multi-year reports) require explicit human confirmation. This bootcamp demonstration server runs in test mode with no real monetary charges.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} | Stockroom Sales Assistant</title>
<style>
body{margin:0;font-family:Arial,sans-serif;background:#f8fafc;color:#0f172a;padding:32px 16px;line-height:1.6}
main{max-width:740px;margin:0 auto;background:#fff;padding:36px;border-radius:16px;border:1px solid #e2e8f0}
h1{margin-top:0;font-size:26px;color:#1e3a8a}
h2{margin-top:24px;font-size:18px;color:#1e293b}
code{background:#f1f5f9;padding:2px 6px;border-radius:4px;font-size:13px}
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export function registerBillingTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps: BillingDeps = {},
) {
  registerAppResource(
    server,
    "PlanStatus",
    PLAN_STATUS_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: true,
          csp: {
            connectDomains: [],
            resourceDomains: [],
          },
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: PLAN_STATUS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: PLAN_STATUS_HTML,
          _meta: {
            ui: {
              prefersBorder: true,
              csp: {
                connectDomains: [],
                resourceDomains: [],
              },
            },
          },
        },
      ],
    }),
  );

  registerAppTool(
    server,
    "get_my_plan",
    {
      title: "View Company Plan & Usage",
      description:
        "Show the signed-in company's current Stockroom plan, monthly tool calls used vs limit, remaining allowance, and subscription status.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: {
        ui: {
          resourceUri: PLAN_STATUS_URI,
        },
      },
    },
    async () => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const mode = normalizeDirectoryMode(deps.directoryMode);
      const plan = await getCompanyPlanFromDb(ctx, deps);
      const periodKey = currentBillingPeriodKey();
      const usage = await callMeterEndpoint<{
        periodKey: string;
        used: number;
        limit: number;
        planId: string;
        status: PlanStatusValue;
      }>(ctx, deps, "usage", {
        periodKey,
        planId: plan.planId,
        limit: plan.monthlyCallLimit,
        status: plan.status,
      });

      const remaining = Math.max(0, usage.limit - usage.used);
      const payload = {
        orgId: ctx.orgId,
        planId: plan.planId,
        displayName: mode === "chatgpt_listing" ? `${plan.planId.toUpperCase()} tier` : plan.displayName,
        status: plan.status,
        monthlyPriceCents: mode === "chatgpt_listing" ? undefined : plan.monthlyPriceCents,
        usedThisMonth: usage.used,
        monthlyCallLimit: usage.limit,
        remainingThisMonth: remaining,
        maxReportYears: plan.maxReportYears,
        periodKey,
        isAdmin: ctx.role === "owner" || ctx.role === "admin",
        listingMode: mode,
        upgradeHint:
          mode === "chatgpt_listing"
            ? undefined
            : ctx.role === "owner" || ctx.role === "admin"
              ? "Call upgrade_plan with target_plan ('pro' or 'team') to open an external test-mode checkout link."
              : "Ask a company admin to run upgrade_plan if more monthly calls are needed.",
      };

      emitAuditLog(
        {
          orgId: ctx.orgId,
          actorId: ctx.userId,
          actorType: "user",
          role: ctx.role,
          tool: "get_my_plan",
          outcome: "allowed",
          durationMs: Date.now() - started,
          requestId: crypto.randomUUID(),
        },
        deps.auditSink,
      );

      const summaryText =
        mode === "chatgpt_listing"
          ? `Company ${ctx.orgId}: ${usage.used}/${usage.limit} monthly calls used (${remaining} remaining, status=${plan.status}, period=${periodKey}).`
          : `Company ${ctx.orgId} is on ${plan.displayName} (${plan.status}): ${usage.used}/${usage.limit} monthly tool calls used (${remaining} remaining for ${periodKey}).`;

      return {
        structuredContent: payload,
        content: [{ type: "text" as const, text: summaryText }],
        _meta: {
          ui: {
            resourceUri: PLAN_STATUS_URI,
          },
        },
      };
    },
  );

  server.registerTool(
    "upgrade_plan",
    {
      title: "Upgrade Company Plan (Admin Only)",
      description:
        "Create a hosted Stripe Checkout link (test mode) outside chat to upgrade the signed-in company's Stockroom plan to Pro (2,000 calls/mo) or Team (10,000 calls/mo). Company admins/owners only.",
      inputSchema: z.object({
        target_plan: z.enum(["pro", "team"]).default("pro"),
        use_elicitation: z
          .boolean()
          .optional()
          .describe("When true, emits MCP URL-mode elicitation; otherwise returns structured/text link fallback."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ target_plan, use_elicitation }) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const mode = normalizeDirectoryMode(deps.directoryMode);

      if (mode === "chatgpt_listing") {
        emitAuditLog(
          {
            orgId: ctx.orgId,
            actorId: ctx.userId,
            actorType: "user",
            role: ctx.role,
            tool: "upgrade_plan",
            outcome: "denied",
            durationMs: Date.now() - started,
            requestId: crypto.randomUUID(),
            reason: "Blocked under chatgpt_listing directory compliance mode.",
          },
          deps.auditSink,
        );
        return {
          isError: true as const,
          content: [{
            type: "text" as const,
            text: "Plan upgrade promotions and checkout links are disabled in ChatGPT directory listing mode.",
          }],
        };
      }

      try {
        assertAdmin(ctx);
      } catch {
        emitAuditLog(
          {
            orgId: ctx.orgId,
            actorId: ctx.userId,
            actorType: "user",
            role: ctx.role,
            tool: "upgrade_plan",
            outcome: "denied",
            durationMs: Date.now() - started,
            requestId: crypto.randomUUID(),
            reason: "Admin or owner role required for upgrade_plan.",
          },
          deps.auditSink,
        );
        return {
          isError: true as const,
          content: [{
            type: "text" as const,
            text: `Forbidden: only a company admin or owner can upgrade "${ctx.orgId}". Your current role is "${ctx.role}".`,
          }],
        };
      }

      const session = await createCheckoutSessionForCompany(ctx, target_plan, deps);
      const targetDef = PLANS[target_plan];

      emitAuditLog(
        {
          orgId: ctx.orgId,
          actorId: ctx.userId,
          actorType: "user",
          role: ctx.role,
          tool: "upgrade_plan",
          outcome: "allowed",
          durationMs: Date.now() - started,
          requestId: crypto.randomUUID(),
        },
        deps.auditSink,
      );

      if (use_elicitation) {
        const codec = deps.confirmationCodec ?? createDestructiveStateCodec();
        const sealedToken = await codec.mintForTool({
          ctx,
          toolName: "upgrade_plan",
          args: { target_plan, sessionId: session.sessionId },
          expectedPhrase: "UPGRADE",
        });

        return inputRequired({
          requestState: sealedToken,
          inputRequests: {
            checkout: {
              method: "elicitation/create",
              params: {
                mode: "url",
                url: session.checkoutUrl,
                elicitationId: session.sessionId,
                message: `Complete external test-mode checkout for Stockroom ${targetDef.displayName} ($${(targetDef.monthlyPriceCents / 100).toFixed(0)}/mo, ${targetDef.monthlyCallLimit.toLocaleString()} calls/mo).`,
              },
            },
          },
        });
      }

      const payload = {
        orgId: ctx.orgId,
        targetPlan: target_plan,
        displayName: targetDef.displayName,
        monthlyPriceCents: targetDef.monthlyPriceCents,
        monthlyCallLimit: targetDef.monthlyCallLimit,
        sessionId: session.sessionId,
        checkoutUrl: session.checkoutUrl,
        mode: session.mode,
      };

      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text:
            `Open this external test-mode checkout page in your browser to upgrade company "${ctx.orgId}" to ${targetDef.displayName} (${targetDef.monthlyCallLimit.toLocaleString()} calls/mo):\n` +
            `[Complete Checkout Outside Chat](${session.checkoutUrl})\n` +
            `After completing checkout, call get_my_plan to confirm your updated quota.`,
        }],
      };
    },
  );
}
