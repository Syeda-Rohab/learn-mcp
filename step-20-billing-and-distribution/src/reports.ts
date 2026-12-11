import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import {
  WorkflowEntrypoint,
  env,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { checkActivePlanForJob } from "./billing";
import { enforceWriteRateLimit, type UserStateDeps } from "./rateLimit";
import {
  assertAdmin,
  createTenantEnvelope,
  TenantAccessError,
  type TenantContext,
  type TenantDbBinding,
  type TenantEnvelope,
  type TenantTier,
} from "./tenant";
import { withTenantDb, type HyperdriveBindings } from "./tenantRouter";

export const SALES_PAGE_SIZE = 50;
export const REPORT_CONFIRM_EVENT = "report-large-confirm";
export const REPORT_APPROVAL_EVENT = "report-approved";
const ADMIN_ROLES = new Set(["owner", "admin"]);
const MEMBER_ROLES = new Set(["owner", "admin", "member"]);

export interface SalesReportWorkflowParams {
  reportId: string;
  year: number;
  endYear?: number;
  confirmLarge?: boolean;
  envelope: TenantEnvelope;
  tier: TenantTier;
  dbBinding: TenantDbBinding;
}

export interface LargeReportConfirmEventPayload {
  responderUserId: string;
  confirmed: boolean;
  respondedAt: string;
  reason?: string;
}

export interface ApprovalEventPayload {
  approverUserId: string;
  approvedAt: string;
}

export interface SalesPageRow {
  orderId: string;
  month: string;
  customerName: string;
  productName: string;
  quantity: number;
  revenue: number;
}

export interface ReportSummary {
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  byMonth: Array<{ month: string; orders: number; units: number; revenue: number }>;
  byProduct: Array<{ productName: string; units: number; revenue: number }>;
  byCustomer: Array<{ customerName: string; orders: number; revenue: number }>;
}

export interface WorkflowStepRunner {
  do<T>(name: string, configOrCallback: unknown, maybeCallback?: () => Promise<T>): Promise<T>;
  sleep(name: string, duration: string | number): Promise<void>;
  waitForEvent<T>(name: string, options: { type: string; timeout?: string | number }): Promise<{ payload: T }>;
}

export interface WorkflowInstanceLike {
  id: string;
  status(): Promise<{ status: string; error?: unknown; output?: unknown }>;
  sendEvent(options: {
    type: string;
    payload: ApprovalEventPayload | LargeReportConfirmEventPayload | Record<string, unknown>;
  }): Promise<void>;
  terminate?(): Promise<void>;
}

export interface WorkflowBindingLike {
  create(options: {
    id?: string;
    params: SalesReportWorkflowParams;
  }): Promise<WorkflowInstanceLike>;
  get(id: string): Promise<WorkflowInstanceLike>;
}

export interface ReportWorkflowDeps {
  authDb?: D1Database;
  hyperdriveBindings?: HyperdriveBindings;
}

export interface ReportToolsDeps extends UserStateDeps {
  workflow?: WorkflowBindingLike;
  hyperdriveBindings?: HyperdriveBindings;
}

export function toolError(message: string) {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: message,
    }],
  };
}

export function getWorkflowBinding(override?: WorkflowBindingLike): WorkflowBindingLike {
  if (override) return override;
  const workerEnv = env as unknown as {
    GENERATE_SALES_REPORT?: WorkflowBindingLike;
  };
  if (!workerEnv.GENERATE_SALES_REPORT) {
    throw new Error("GENERATE_SALES_REPORT workflow binding is not configured.");
  }
  return workerEnv.GENERATE_SALES_REPORT;
}

export function getWorkflowAuthDb(override?: D1Database): D1Database {
  if (override) return override;
  const workerEnv = env as unknown as {
    learn_mcp_step_20_auth: D1Database;
  };
  return workerEnv.learn_mcp_step_20_auth;
}

function runNamedStep<T>(
  step: WorkflowStepRunner,
  name: string,
  fn: () => Promise<T>,
): Promise<T> {
  return step.do<T>(
    name,
    {
      retries: {
        limit: 3,
        delay: "2 seconds",
        backoff: "exponential",
      },
      timeout: "30 seconds",
    },
    fn,
  );
}

export function computeSalesSummary(lines: SalesPageRow[]): ReportSummary {
  const orderIds = new Set<string>();
  let totalUnits = 0;
  let totalRevenue = 0;

  const monthMap = new Map<string, { orders: Set<string>; units: number; revenue: number }>();
  const productMap = new Map<string, { units: number; revenue: number }>();
  const customerMap = new Map<string, { orders: Set<string>; revenue: number }>();

  for (const line of lines) {
    orderIds.add(line.orderId);
    totalUnits += line.quantity;
    totalRevenue += line.revenue;

    let m = monthMap.get(line.month);
    if (!m) {
      m = { orders: new Set(), units: 0, revenue: 0 };
      monthMap.set(line.month, m);
    }
    m.orders.add(line.orderId);
    m.units += line.quantity;
    m.revenue += line.revenue;

    let p = productMap.get(line.productName);
    if (!p) {
      p = { units: 0, revenue: 0 };
      productMap.set(line.productName, p);
    }
    p.units += line.quantity;
    p.revenue += line.revenue;

    let c = customerMap.get(line.customerName);
    if (!c) {
      c = { orders: new Set(), revenue: 0 };
      customerMap.set(line.customerName, c);
    }
    c.orders.add(line.orderId);
    c.revenue += line.revenue;
  }

  return {
    totalOrders: orderIds.size,
    totalUnits,
    totalRevenue: Number(totalRevenue.toFixed(2)),
    byMonth: [...monthMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, v]) => ({
        month,
        orders: v.orders.size,
        units: v.units,
        revenue: Number(v.revenue.toFixed(2)),
      })),
    byProduct: [...productMap.entries()]
      .map(([productName, v]) => ({
        productName,
        units: v.units,
        revenue: Number(v.revenue.toFixed(2)),
      }))
      .sort((a, b) => b.revenue - a.revenue || a.productName.localeCompare(b.productName))
      .slice(0, 20),
    byCustomer: [...customerMap.entries()]
      .map(([customerName, v]) => ({
        customerName,
        orders: v.orders.size,
        revenue: Number(v.revenue.toFixed(2)),
      }))
      .sort((a, b) => b.revenue - a.revenue || a.customerName.localeCompare(b.customerName))
      .slice(0, 20),
  };
}

/**
 * Durable multi-stage sales report workflow core:
 * 1) Paged Neon reads under tenant RLS (`fetch-sales-page-N`)
 * 2) Deterministic rollup (`compute-report-summary`)
 * 3) Idempotent draft save (`save-draft-report`)
 * 4) Brief durable sleep + approval wait (`step.waitForEvent`)
 * 5) Live D1 admin & starter authority re-check right before idempotent `publish-report`.
 */
export async function runSalesReportWorkflow(
  params: SalesReportWorkflowParams,
  step: WorkflowStepRunner,
  deps: ReportWorkflowDeps = {},
): Promise<{ reportId: string; status: string; totalOrders: number; totalRevenue: number }> {
  const tenantCtx: TenantContext = {
    orgId: params.envelope.orgId,
    userId: params.envelope.userId,
    role: "member",
    tier: params.tier,
    dbBinding: params.dbBinding,
  };

  const authDb = getWorkflowAuthDb(deps.authDb);
  const startYear = params.year;
  const effectiveEndYear =
    typeof params.endYear === "number" && params.endYear >= startYear
      ? params.endYear
      : startYear;
  const startDate = `${startYear}-01-01`;
  const endDate = `${effectiveEndYear}-12-31`;
  const needsLargeConfirm = effectiveEndYear > startYear && params.confirmLarge !== true;

  const isReportCancelled = async (): Promise<boolean> => {
    const cancelled = await withTenantDb(
      tenantCtx,
      async (db) => {
        const res = await db.query<{ status: string }>(
          `SELECT status FROM public.reports WHERE org_id = $1 AND report_id = $2 LIMIT 1`,
          [tenantCtx.orgId, params.reportId],
        );
        return res.rows[0]?.status === "cancelled";
      },
      deps.hyperdriveBindings,
    );
    if (cancelled) return true;

    const planCheck = await checkActivePlanForJob(tenantCtx, {
      hyperdriveBindings: deps.hyperdriveBindings,
    });
    if (!planCheck.active) {
      await withTenantDb(
        tenantCtx,
        async (db) => {
          await db.query(
            `UPDATE public.reports
             SET status = 'cancelled',
                 current_step = 'cancelled',
                 progress_percent = 100,
                 status_message = $3,
                 cancellation_reason = $3,
                 cancelled_at = COALESCE(cancelled_at, NOW()),
                 input_request_json = NULL,
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2
               AND status NOT IN ('published', 'refused', 'cancelled')`,
            [tenantCtx.orgId, params.reportId, planCheck.reason],
          );
        },
        deps.hyperdriveBindings,
      );
      return true;
    }
    return false;
  };

  try {
    if (await isReportCancelled()) {
      return {
        reportId: params.reportId,
        status: "cancelled",
        totalOrders: 0,
        totalRevenue: 0,
      };
    }

    if (needsLargeConfirm) {
      const promptMessage =
        `Confirm generating a multi-year sales report across ${startYear}-${effectiveEndYear} ` +
        `(more than 12 months of order lines).`;

      await runNamedStep(step, "require-large-report-input", async () => {
        await withTenantDb(
          tenantCtx,
          async (db) => {
            await db.query(
              `UPDATE public.reports
               SET status = 'input_required',
                   current_step = 'input_required',
                   progress_percent = 15,
                   status_message = $3,
                   input_request_json = $4::jsonb,
                   updated_at = NOW()
               WHERE org_id = $1 AND report_id = $2
                 AND status NOT IN ('cancelled', 'published', 'refused')`,
              [
                tenantCtx.orgId,
                params.reportId,
                promptMessage,
                JSON.stringify({
                  kind: "confirm_large_report",
                  message: promptMessage,
                  startYear,
                  endYear: effectiveEndYear,
                }),
              ],
            );
          },
          deps.hyperdriveBindings,
        );
        return true;
      });

      const confirmEvent = await step.waitForEvent<LargeReportConfirmEventPayload>(
        "wait-for-large-confirm",
        {
          type: REPORT_CONFIRM_EVENT,
          timeout: "7 days",
        },
      );

      const confirmCheck = await runNamedStep(step, "verify-confirm-member", async () => {
        if (await isReportCancelled()) {
          return { proceed: false, reason: "Report task was cancelled." };
        }

        const starterRow = await authDb
          .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
          .bind(tenantCtx.userId, tenantCtx.orgId)
          .first<{ role: string }>();

        const responderRow = await authDb
          .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
          .bind(confirmEvent.payload.responderUserId, tenantCtx.orgId)
          .first<{ role: string }>();

        const starterActive =
          starterRow !== null && MEMBER_ROLES.has(String(starterRow.role ?? "").toLowerCase());
        const responderActive =
          responderRow !== null && MEMBER_ROLES.has(String(responderRow.role ?? "").toLowerCase());
        const responderAuthorized = confirmEvent.payload.responderUserId === tenantCtx.userId;

        if (!starterActive || !responderActive || !responderAuthorized || !confirmEvent.payload.confirmed) {
          const reason = !starterActive
            ? "Task cancelled before resume: the caller who started this run is no longer an active member of this company."
            : !responderActive || !responderAuthorized
              ? "Task cancelled before resume: responder is not authorized for this company task."
              : confirmEvent.payload.reason || "Multi-year report declined during confirmation.";

          await withTenantDb(
            tenantCtx,
            async (db) => {
              await db.query(
                `UPDATE public.reports
                 SET status = 'cancelled',
                     current_step = 'cancelled',
                     progress_percent = 100,
                     status_message = $3,
                     cancellation_reason = $3,
                     cancelled_by_user_id = $4,
                     cancelled_at = COALESCE(cancelled_at, NOW()),
                     input_request_json = NULL,
                     updated_at = NOW()
                 WHERE org_id = $1 AND report_id = $2
                   AND status <> 'published'`,
                [tenantCtx.orgId, params.reportId, reason, confirmEvent.payload.responderUserId],
              );
            },
            deps.hyperdriveBindings,
          );
          return { proceed: false, reason };
        }

        await withTenantDb(
          tenantCtx,
          async (db) => {
            await db.query(
              `UPDATE public.reports
               SET status = 'running',
                   current_step = 'confirmed',
                   progress_percent = 25,
                   status_message = 'Multi-year report confirmed; scanning sales orders.',
                   input_request_json = NULL,
                   updated_at = NOW()
               WHERE org_id = $1 AND report_id = $2
                 AND status NOT IN ('cancelled', 'published', 'refused')`,
              [tenantCtx.orgId, params.reportId],
            );
          },
          deps.hyperdriveBindings,
        );
        return { proceed: true, reason: null };
      });

      if (!confirmCheck.proceed) {
        return {
          reportId: params.reportId,
          status: "cancelled",
          totalOrders: 0,
          totalRevenue: 0,
        };
      }
    }

    const allLines: SalesPageRow[] = [];
    let afterOrderId = "";
    let page = 1;

    while (page <= 100) {
      if (await isReportCancelled()) {
        return {
          reportId: params.reportId,
          status: "cancelled",
          totalOrders: 0,
          totalRevenue: 0,
        };
      }

      const pageCursor = afterOrderId;
      const progress = Math.min(60, 25 + page * 10);
      const pageResult = await runNamedStep(
        step,
        `fetch-sales-page-${page}`,
        async () => {
          return withTenantDb(
            tenantCtx,
            async (db) => {
              await db.query(
                `UPDATE public.reports
                 SET current_step = $3,
                     progress_percent = GREATEST(progress_percent, $4::int),
                     status_message = $5,
                     updated_at = NOW()
                 WHERE org_id = $1 AND report_id = $2
                   AND status NOT IN ('cancelled', 'published', 'refused')`,
                [
                  tenantCtx.orgId,
                  params.reportId,
                  `fetch-sales-page-${page}`,
                  progress,
                  `Fetching sales orders (${startYear}${effectiveEndYear > startYear ? `-${effectiveEndYear}` : ""}) page ${page}`,
                ],
              );

              const orderPage = await db.query<{ order_id: string }>(
                `SELECT o.order_id
                 FROM public.orders o
                 WHERE o.org_id = $1
                   AND o.order_date >= $2::date
                   AND o.order_date <= $3::date
                   AND o.order_id > $4
                 ORDER BY o.order_id ASC
                 LIMIT $5::int`,
                [tenantCtx.orgId, startDate, endDate, pageCursor, SALES_PAGE_SIZE],
              );

              if (orderPage.rows.length === 0) {
                return { rows: [] as SalesPageRow[], nextCursor: null as string | null };
              }

              const ids = orderPage.rows.map((r) => r.order_id);
              const detailRes = await db.query<{
                order_id: string;
                month: string;
                customer_name: string;
                product_name: string;
                quantity: number;
                revenue: string | number;
              }>(
                `SELECT o.order_id,
                        TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                        c.customer_name,
                        p.product_name,
                        oi.quantity,
                        (oi.quantity * oi.unit_price)::float8 AS revenue
                 FROM public.orders o
                 JOIN public.customers c
                   ON c.org_id = o.org_id AND c.customer_id = o.customer_id
                 JOIN public.order_items oi
                   ON oi.org_id = o.org_id AND oi.order_id = o.order_id
                 JOIN public.products p
                   ON p.org_id = oi.org_id AND p.product_id = oi.product_id
                 WHERE o.org_id = $1
                   AND o.order_id = ANY($2::text[])
                 ORDER BY o.order_id ASC, oi.order_item_id ASC`,
                [tenantCtx.orgId, ids],
              );

              const mapped: SalesPageRow[] = detailRes.rows.map((r) => ({
                orderId: r.order_id,
                month: r.month,
                customerName: r.customer_name,
                productName: r.product_name,
                quantity: Number(r.quantity),
                revenue: Number(r.revenue),
              }));

              const nextCursor =
                orderPage.rows.length === SALES_PAGE_SIZE
                  ? orderPage.rows[orderPage.rows.length - 1].order_id
                  : null;
              return { rows: mapped, nextCursor };
            },
            deps.hyperdriveBindings,
          );
        },
      );

      allLines.push(...pageResult.rows);
      if (!pageResult.nextCursor) {
        break;
      }
      afterOrderId = pageResult.nextCursor;
      page += 1;
    }

    const summary = await runNamedStep(step, "compute-report-summary", async () => {
      await withTenantDb(
        tenantCtx,
        async (db) => {
          await db.query(
            `UPDATE public.reports
             SET current_step = 'compute-report-summary',
                 progress_percent = 70,
                 status_message = 'Computing sales summary rollups.',
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2
               AND status NOT IN ('cancelled', 'published', 'refused')`,
            [tenantCtx.orgId, params.reportId],
          );
        },
        deps.hyperdriveBindings,
      );
      return computeSalesSummary(allLines);
    });

    if (await isReportCancelled()) {
      return {
        reportId: params.reportId,
        status: "cancelled",
        totalOrders: 0,
        totalRevenue: 0,
      };
    }

    await runNamedStep(step, "save-draft-report", async () => {
      await withTenantDb(
        tenantCtx,
        async (db) => {
          await db.query(
            `INSERT INTO public.reports
               (org_id, report_id, run_id, user_id, year, end_year, status, current_step,
                progress_percent, status_message, total_orders, total_units, total_revenue, summary_json, updated_at)
             VALUES ($1, $2, $2, $3, $4::int, $5::int, 'awaiting_approval', 'awaiting-approval',
                     80, 'Compiled draft ready; awaiting admin approval.', $6::int, $7::int, $8::numeric, $9::jsonb, NOW())
             ON CONFLICT (org_id, report_id) DO UPDATE SET
               status = CASE WHEN public.reports.status = 'cancelled' THEN 'cancelled' ELSE 'awaiting_approval' END,
               current_step = CASE WHEN public.reports.status = 'cancelled' THEN 'cancelled' ELSE 'awaiting-approval' END,
               progress_percent = CASE WHEN public.reports.status = 'cancelled' THEN 100 ELSE 80 END,
               status_message = CASE
                 WHEN public.reports.status = 'cancelled' THEN public.reports.status_message
                 ELSE 'Compiled draft ready; awaiting admin approval.'
               END,
               total_orders = EXCLUDED.total_orders,
               total_units = EXCLUDED.total_units,
               total_revenue = EXCLUDED.total_revenue,
               summary_json = EXCLUDED.summary_json,
               updated_at = NOW()`,
            [
              tenantCtx.orgId,
              params.reportId,
              tenantCtx.userId,
              startYear,
              effectiveEndYear,
              summary.totalOrders,
              summary.totalUnits,
              summary.totalRevenue,
              JSON.stringify(summary),
            ],
          );
        },
        deps.hyperdriveBindings,
      );
      return true;
    });

    if (await isReportCancelled()) {
      return {
        reportId: params.reportId,
        status: "cancelled",
        totalOrders: 0,
        totalRevenue: 0,
      };
    }

    await step.sleep("settle-before-approval", "1 second");

    const approval = await step.waitForEvent<ApprovalEventPayload>("wait-for-approval", {
      type: REPORT_APPROVAL_EVENT,
      timeout: "7 days",
    });

    const outcome = await runNamedStep(step, "publish-report", async () => {
      if (await isReportCancelled()) {
        return {
          status: "cancelled" as const,
          refusalReason: "Task was cancelled before publish.",
        };
      }

      const approverRow = await authDb
        .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
        .bind(approval.payload.approverUserId, tenantCtx.orgId)
        .first<{ role: string }>();

      const starterRow = await authDb
        .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
        .bind(tenantCtx.userId, tenantCtx.orgId)
        .first<{ role: string }>();

      const approverIsAdmin =
        approverRow !== null && ADMIN_ROLES.has(String(approverRow.role ?? "").toLowerCase());
      const starterStillMember =
        starterRow !== null && MEMBER_ROLES.has(String(starterRow.role ?? "").toLowerCase());

      if (!approverIsAdmin || !starterStillMember) {
        const refusalReason = !approverIsAdmin
          ? "Approval refused before publish: approver no longer holds an admin or owner role in this company."
          : "Report refused before publish: the user who started this run is no longer an active member of this company.";

        await withTenantDb(
          tenantCtx,
          async (db) => {
            await db.query(
              `UPDATE public.reports
               SET status = 'refused',
                   current_step = 'refused',
                   progress_percent = 100,
                   status_message = $3,
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND report_id = $2
                 AND status NOT IN ('cancelled', 'published')`,
              [tenantCtx.orgId, params.reportId, refusalReason],
            );
          },
          deps.hyperdriveBindings,
        );
        return { status: "refused" as const, refusalReason };
      }

      const updated = await withTenantDb(
        tenantCtx,
        async (db) => {
          const res = await db.query<{ status: string }>(
            `UPDATE public.reports
             SET status = 'published',
                 current_step = 'published',
                 progress_percent = 100,
                 status_message = 'Sales report published.',
                 approved_by_user_id = $3,
                 approved_at = COALESCE(approved_at, $4::timestamptz),
                 published_at = COALESCE(published_at, NOW()),
                 updated_at = NOW()
             WHERE org_id = $1 AND report_id = $2
               AND status NOT IN ('cancelled', 'refused')
             RETURNING status`,
            [
              tenantCtx.orgId,
              params.reportId,
              approval.payload.approverUserId,
              approval.payload.approvedAt,
            ],
          );
          return res.rows[0]?.status ?? "cancelled";
        },
        deps.hyperdriveBindings,
      );
      if (updated === "cancelled") {
        return {
          status: "cancelled" as const,
          refusalReason: "Task was cancelled before publish.",
        };
      }
      return { status: "published" as const, refusalReason: null };
    });

    return {
      reportId: params.reportId,
      status: outcome.status,
      totalOrders: summary.totalOrders,
      totalRevenue: summary.totalRevenue,
    };
  } catch (err) {
    const reason = err instanceof Error ? err.message : "Workflow run failed.";
    await withTenantDb(
      tenantCtx,
      async (db) => {
        await db.query(
          `UPDATE public.reports
           SET status = 'failed',
               current_step = 'failed',
               progress_percent = 100,
               status_message = $3,
               error_reason = $3,
               updated_at = NOW()
           WHERE org_id = $1 AND report_id = $2
             AND status NOT IN ('published', 'refused', 'cancelled')`,
          [tenantCtx.orgId, params.reportId, reason],
        );
      },
      deps.hyperdriveBindings,
    ).catch(() => {});
    throw err;
  }
}

export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  SalesReportWorkflowParams
> {
  override async run(
    event: WorkflowEvent<SalesReportWorkflowParams>,
    step: WorkflowStep,
  ) {
    return runSalesReportWorkflow(
      event.payload,
      step as unknown as WorkflowStepRunner,
    );
  }
}

export function registerReportTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps: ReportToolsDeps = {},
) {
  server.registerTool(
    "start_sales_report",
    {
      description:
        "Start a durable Cloudflare Workflow (generate_sales_report) to compile an annual Stockroom sales report in pages under Neon row-level security " +
        "and pause for admin approval before publishing. Immediately returns a report_id/run_id for get_report_status.",
      inputSchema: z.object({
        year: z.number().int().min(2000).max(2100).default(2026),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ year }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const reportId = crypto.randomUUID();
      const envelope = createTenantEnvelope(ctx);

      await withTenantDb(
        ctx,
        async (db) => {
          await db.query(
            `INSERT INTO public.reports
               (org_id, report_id, run_id, user_id, year, end_year, status, current_step, progress_percent, status_message)
             VALUES ($1, $2, $2, $3, $4::int, $4::int, 'running', 'queued', 5, 'Report workflow queued.')`,
            [ctx.orgId, reportId, ctx.userId, year],
          );
        },
        deps.hyperdriveBindings,
      );

      const workflow = getWorkflowBinding(deps.workflow);
      try {
        const instance = await workflow.create({
          id: reportId,
          params: {
            reportId,
            year,
            envelope,
            tier: ctx.tier,
            dbBinding: ctx.dbBinding,
          },
        });

        const result = {
          reportId,
          runId: instance.id,
          orgId: ctx.orgId,
          tier: ctx.tier,
          year,
          status: "running",
          nextStep: `Poll get_report_status with report_id="${reportId}" until status reaches awaiting_approval, then have an admin call approve_report.`,
        };

        return {
          structuredContent: result,
          content: [{
            type: "text" as const,
            text: JSON.stringify(result, null, 2),
          }],
        };
      } catch (err) {
        await withTenantDb(
          ctx,
          async (db) => {
            await db.query(
              `UPDATE public.reports
               SET status = 'failed', current_step = 'failed', error_reason = $3, updated_at = NOW()
               WHERE org_id = $1 AND report_id = $2`,
              [
                ctx.orgId,
                reportId,
                err instanceof Error ? err.message : "Failed to start Workflow instance.",
              ],
            );
          },
          deps.hyperdriveBindings,
        ).catch(() => {});
        return toolError("Failed to start the sales report workflow. Please try again.");
      }
    },
  );

  server.registerTool(
    "get_report_status",
    {
      description:
        "Check the current durable Workflow step, status, any failure/refusal reason, and concise report summary for a report belonging to the signed-in company.",
      inputSchema: z.object({
        report_id: z.string().trim().min(1).max(120),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ report_id }) => {
      const ctx = await resolveCtx();
      const row = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<{
            report_id: string;
            run_id: string;
            year: number;
            end_year: number | null;
            status: string;
            current_step: string;
            progress_percent: number;
            status_message: string | null;
            input_request_json: Record<string, unknown> | null;
            total_orders: number;
            total_units: number;
            total_revenue: string | number;
            summary_json: ReportSummary | null;
            approved_by_user_id: string | null;
            published_at: string | null;
            error_reason: string | null;
            refusal_reason: string | null;
            cancellation_reason: string | null;
            updated_at: string;
          }>(
            `SELECT report_id, run_id, year, COALESCE(end_year, year) AS end_year,
                    status, current_step, COALESCE(progress_percent, 0) AS progress_percent,
                    status_message, input_request_json,
                    total_orders, total_units, total_revenue, summary_json,
                    approved_by_user_id, published_at, error_reason, refusal_reason,
                    cancellation_reason, updated_at
             FROM public.reports
             WHERE org_id = $1 AND (report_id = $2 OR run_id = $2)
             LIMIT 1`,
            [ctx.orgId, report_id],
          );
          return res.rows[0] ?? null;
        },
        deps.hyperdriveBindings,
      );

      if (!row) {
        return toolError("Report not found for this company.");
      }

      let workflowEngineState: string | null = null;
      try {
        const workflow = getWorkflowBinding(deps.workflow);
        const instance = await workflow.get(row.run_id);
        const wfStatus = await instance.status();
        workflowEngineState = wfStatus.status;
      } catch {
        // Best-effort status inspection; Neon remains source of truth for tenant report status.
      }

      const payload = {
        reportId: row.report_id,
        runId: row.run_id,
        orgId: ctx.orgId,
        tier: ctx.tier,
        year: Number(row.year),
        startYear: Number(row.year),
        endYear: Number(row.end_year ?? row.year),
        status: row.status,
        currentStep: row.current_step,
        progressPercent: Number(row.progress_percent ?? 0),
        statusMessage: row.status_message,
        inputRequest: row.input_request_json,
        workflowEngineState,
        totalOrders: Number(row.total_orders),
        totalUnits: Number(row.total_units),
        totalRevenue: Number(row.total_revenue),
        summary: row.summary_json,
        approvedByUserId: row.approved_by_user_id,
        publishedAt: row.published_at,
        errorReason: row.error_reason,
        refusalReason: row.refusal_reason,
        cancellationReason: row.cancellation_reason,
        updatedAt: row.updated_at,
      };

      return {
        structuredContent: payload,
        content: [{
          type: "text" as const,
          text: JSON.stringify(payload, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "approve_report",
    {
      description:
        "Admin-only: send the approval event to a paused generate_sales_report Workflow run belonging to the signed-in company so it proceeds to publish.",
      inputSchema: z.object({
        report_id: z.string().trim().min(1).max(120),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ report_id }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        assertAdmin(ctx);
      } catch (err) {
        if (err instanceof TenantAccessError) {
          return toolError(err.message);
        }
        throw err;
      }

      const row = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<{
            report_id: string;
            run_id: string;
            status: string;
          }>(
            `SELECT report_id, run_id, status
             FROM public.reports
             WHERE org_id = $1 AND (report_id = $2 OR run_id = $2)
             LIMIT 1`,
            [ctx.orgId, report_id],
          );
          return res.rows[0] ?? null;
        },
        deps.hyperdriveBindings,
      );

      if (!row) {
        return toolError("Report not found for this company.");
      }
      if (row.status === "published") {
        return toolError("Report is already published.");
      }
      if (row.status === "cancelled" || row.status === "refused" || row.status === "failed") {
        return toolError(`Cannot approve report in "${row.status}" state. Start a new report run instead.`);
      }

      const workflow = getWorkflowBinding(deps.workflow);
      const instance = await workflow.get(row.run_id);
      const approvedAt = new Date().toISOString();
      await instance.sendEvent({
        type: REPORT_APPROVAL_EVENT,
        payload: {
          approverUserId: ctx.userId,
          approvedAt,
        },
      });

      const result = {
        reportId: row.report_id,
        runId: row.run_id,
        orgId: ctx.orgId,
        approvalEventSent: true,
        approvedByUserId: ctx.userId,
        approvedAt,
        nextStep: `Poll get_report_status with report_id="${row.report_id}" to confirm status transitions to published.`,
      };

      return {
        structuredContent: result,
        content: [{
          type: "text" as const,
          text: JSON.stringify(result, null, 2),
        }],
      };
    },
  );
}
