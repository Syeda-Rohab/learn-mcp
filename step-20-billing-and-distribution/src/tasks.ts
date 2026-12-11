import * as z from "zod/v4";
import {
  McpServer,
  ProtocolError,
  ProtocolErrorCode,
  RELATED_TASK_META_KEY,
  type Task,
  type TaskStatus,
} from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { TASK_STATUS_HTML } from "./generated/widgets";
import { getCompanyPlanFromDb } from "./billing";
import { enforceWriteRateLimit, type UserStateDeps } from "./rateLimit";
import {
  createDestructiveStateCodec,
  emitAuditLog,
  enforceDestructiveConfirmation,
  redactSecrets,
  type AuditSink,
  type DestructiveCodecBundle,
} from "./security";
import {
  getWorkflowAuthDb,
  getWorkflowBinding,
  REPORT_APPROVAL_EVENT,
  REPORT_CONFIRM_EVENT,
  toolError,
  type ReportSummary,
  type WorkflowBindingLike,
} from "./reports";
import {
  assertAdmin,
  createTenantEnvelope,
  TenantAccessError,
  type TenantContext,
} from "./tenant";
import { withTenantDb, type HyperdriveBindings } from "./tenantRouter";

export const TASKS_EXTENSION_ID = "io.modelcontextprotocol/tasks";
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
const ADMIN_ROLES = new Set(["owner", "admin"]);
const MEMBER_ROLES = new Set(["owner", "admin", "member"]);

export interface TaskDeps extends UserStateDeps {
  authDb?: D1Database;
  workflow?: WorkflowBindingLike;
  hyperdriveBindings?: HyperdriveBindings;
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
}

interface ReportTaskDbRow {
  org_id: string;
  report_id: string;
  run_id: string;
  user_id: string;
  year: number;
  end_year: number | null;
  status: string;
  current_step: string;
  progress_percent: number;
  status_message: string | null;
  input_request_json: Record<string, unknown> | null;
  idempotency_key: string | null;
  total_orders: number;
  total_units: number;
  total_revenue: string | number;
  summary_json: ReportSummary | null;
  approved_by_user_id: string | null;
  published_at: string | null;
  error_reason: string | null;
  refusal_reason: string | null;
  cancellation_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface TaskPayloadResult {
  task: Task;
  reportId: string;
  runId: string;
  orgId: string;
  tier: string;
  startYear: number;
  endYear: number;
  status: string;
  currentStep: string;
  progressPercent: number;
  statusMessage: string;
  inputRequest: Record<string, unknown> | null;
  totalOrders: number;
  totalUnits: number;
  totalRevenue: number;
  summary: ReportSummary | null;
  approvedByUserId: string | null;
  publishedAt: string | null;
  errorReason: string | null;
  refusalReason: string | null;
  cancellationReason: string | null;
  workflowEngineState?: string | null;
  idempotentReplay?: boolean;
}

export function mapDbStatusToMcpTaskStatus(dbStatus: string): TaskStatus {
  switch (dbStatus) {
    case "running":
      return "working";
    case "input_required":
    case "awaiting_approval":
      return "input_required";
    case "published":
      return "completed";
    case "cancelled":
      return "cancelled";
    case "refused":
    case "failed":
      return "failed";
    default:
      return "working";
  }
}

function toIsoString(value: string | Date | undefined): string {
  if (!value) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? new Date().toISOString() : new Date(parsed).toISOString();
}

function buildTaskPayload(
  ctx: TenantContext,
  row: ReportTaskDbRow,
  extras?: { workflowEngineState?: string | null; idempotentReplay?: boolean },
): TaskPayloadResult {
  const mcpStatus = mapDbStatusToMcpTaskStatus(row.status);
  const statusMessage =
    row.status_message ||
    (row.status === "input_required"
      ? "Confirmation required before compiling multi-year sales report."
      : row.status === "awaiting_approval"
        ? "Draft ready; awaiting admin approval."
        : row.status === "published"
          ? "Sales report published."
          : row.status === "cancelled"
            ? row.cancellation_reason || "Task cancelled."
            : row.status === "refused"
              ? row.refusal_reason || "Task refused."
              : row.status === "failed"
                ? row.error_reason || "Task failed."
                : `Stage: ${row.current_step}`);

  const task: Task = {
    taskId: row.report_id,
    status: mcpStatus,
    ttl: null,
    createdAt: toIsoString(row.created_at),
    lastUpdatedAt: toIsoString(row.updated_at),
    pollInterval: mcpStatus === "working" ? 2000 : undefined,
    statusMessage,
  };

  return {
    task,
    reportId: row.report_id,
    runId: row.run_id,
    orgId: ctx.orgId,
    tier: ctx.tier,
    startYear: Number(row.year),
    endYear: Number(row.end_year ?? row.year),
    status: row.status,
    currentStep: row.current_step,
    progressPercent: Number(row.progress_percent ?? 0),
    statusMessage,
    inputRequest: row.input_request_json,
    totalOrders: Number(row.total_orders ?? 0),
    totalUnits: Number(row.total_units ?? 0),
    totalRevenue: Number(row.total_revenue ?? 0),
    summary: row.summary_json,
    approvedByUserId: row.approved_by_user_id,
    publishedAt: row.published_at,
    errorReason: row.error_reason,
    refusalReason: row.refusal_reason,
    cancellationReason: row.cancellation_reason,
    ...(extras?.workflowEngineState !== undefined
      ? { workflowEngineState: extras.workflowEngineState }
      : {}),
    ...(extras?.idempotentReplay ? { idempotentReplay: true } : {}),
  };
}

async function fetchTenantTaskRow(
  ctx: TenantContext,
  taskId: string,
  deps: TaskDeps = {},
): Promise<ReportTaskDbRow | null> {
  return withTenantDb(
    ctx,
    async (db) => {
      const res = await db.query<ReportTaskDbRow>(
        `SELECT org_id, report_id, run_id, user_id, year,
                COALESCE(end_year, year) AS end_year,
                status, current_step, COALESCE(progress_percent, 0) AS progress_percent,
                status_message, input_request_json, idempotency_key,
                total_orders, total_units, total_revenue, summary_json,
                approved_by_user_id, published_at, error_reason, refusal_reason,
                cancellation_reason, created_at, updated_at
         FROM public.reports
         WHERE org_id = $1 AND (report_id = $2 OR run_id = $2)
         LIMIT 1`,
        [ctx.orgId, taskId],
      );
      return res.rows[0] ?? null;
    },
    deps.hyperdriveBindings,
  );
}

async function checkD1MemberRole(
  authDb: D1Database,
  userId: string,
  orgId: string,
): Promise<string | null> {
  const row = await authDb
    .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  if (!row) return null;
  const normalized = String(row.role ?? "").trim().toLowerCase();
  return MEMBER_ROLES.has(normalized) ? normalized : null;
}

async function terminateWorkflowBestEffort(
  workflow: WorkflowBindingLike,
  runId: string,
): Promise<void> {
  try {
    const instance = await workflow.get(runId);
    if (typeof instance.terminate === "function") {
      await instance.terminate();
    }
  } catch {
    // Workflow instance may already have exited; Neon status remains authoritative.
  }
}

export async function createSalesReportTask(
  ctx: TenantContext,
  input: {
    startYear: number;
    endYear: number;
    confirmLarge?: boolean;
    idempotencyKey?: string;
  },
  deps: TaskDeps = {},
): Promise<TaskPayloadResult> {
  if (input.endYear < input.startYear) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "end_year must be greater than or equal to start_year.",
    );
  }

  const trimmedKey = input.idempotencyKey?.trim() || undefined;
  if (trimmedKey) {
    const existing = await withTenantDb(
      ctx,
      async (db) => {
        const res = await db.query<ReportTaskDbRow>(
          `SELECT org_id, report_id, run_id, user_id, year,
                  COALESCE(end_year, year) AS end_year,
                  status, current_step, COALESCE(progress_percent, 0) AS progress_percent,
                  status_message, input_request_json, idempotency_key,
                  total_orders, total_units, total_revenue, summary_json,
                  approved_by_user_id, published_at, error_reason, refusal_reason,
                  cancellation_reason, created_at, updated_at
           FROM public.reports
           WHERE org_id = $1 AND idempotency_key = $2
           LIMIT 1`,
          [ctx.orgId, trimmedKey],
        );
        return res.rows[0] ?? null;
      },
      deps.hyperdriveBindings,
    );
    if (existing) {
      return buildTaskPayload(ctx, existing, { idempotentReplay: true });
    }
  }

  const needsConfirm = input.endYear > input.startYear && input.confirmLarge !== true;
  if (input.endYear > input.startYear && input.confirmLarge === false) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Multi-year sales report generation was declined (confirm_large=false).",
    );
  }

  const reportId = crypto.randomUUID();
  const envelope = createTenantEnvelope(ctx);
  let estimatedOrders: number | null = null;
  if (needsConfirm) {
    estimatedOrders = await withTenantDb(
      ctx,
      async (db) => {
        const countRes = await db.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt
           FROM public.orders
           WHERE org_id = $1
             AND order_date >= $2::date
             AND order_date <= $3::date`,
          [ctx.orgId, `${input.startYear}-01-01`, `${input.endYear}-12-31`],
        );
        return Number(countRes.rows[0]?.cnt ?? 0);
      },
      deps.hyperdriveBindings,
    );
  }
  const yearSpan = input.endYear - input.startYear + 1;
  let quotaNote = "";
  if (needsConfirm) {
    try {
      const plan = await getCompanyPlanFromDb(ctx, {
        hyperdriveBindings: deps.hyperdriveBindings,
      });
      const stepSharePct = plan.monthlyCallLimit > 0
        ? Math.min(100, Math.round((Math.max(1, yearSpan) / plan.monthlyCallLimit) * 100))
        : 100;
      quotaNote = ` Quota cost check: uses monthly company allowance (~${stepSharePct}%+ of your ${plan.monthlyCallLimit.toLocaleString()} calls/mo on ${plan.displayName}).`;
    } catch {
      // Non-fatal if company_plans lookup is mocked out in minimal unit tests.
    }
  }
  const initialStatus = needsConfirm ? "input_required" : "running";
  const initialStep = needsConfirm ? "input_required" : "queued";
  const initialProgress = needsConfirm ? 15 : 5;
  const initialMessage = needsConfirm
    ? `Confirmation required before scanning ${yearSpan} years (${input.startYear}-${input.endYear}, ~${estimatedOrders ?? 0} orders).${quotaNote}`
    : `Report task queued (${input.startYear}${input.endYear > input.startYear ? `-${input.endYear}` : ""}).`;
  const initialInputReq = needsConfirm
    ? {
        kind: "confirm_large_report",
        message: initialMessage,
        startYear: input.startYear,
        endYear: input.endYear,
        yearSpan,
        estimatedOrders,
        requestedSchema: {
          type: "object",
          properties: {
            confirm: { type: "boolean" },
          },
          required: ["confirm"],
        },
      }
    : null;

  const inserted = await withTenantDb(
    ctx,
    async (db) => {
      const res = await db.query<ReportTaskDbRow>(
        `INSERT INTO public.reports
           (org_id, report_id, run_id, user_id, year, end_year, status, current_step,
            progress_percent, status_message, input_request_json, idempotency_key)
         VALUES ($1, $2, $2, $3, $4::int, $5::int, $6, $7, $8::int, $9, $10::jsonb, $11)
         ON CONFLICT (org_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
         RETURNING org_id, report_id, run_id, user_id, year, end_year, status, current_step,
                   progress_percent, status_message, input_request_json, idempotency_key,
                   total_orders, total_units, total_revenue, summary_json,
                   approved_by_user_id, published_at, error_reason, refusal_reason,
                   cancellation_reason, created_at, updated_at`,
        [
          ctx.orgId,
          reportId,
          ctx.userId,
          input.startYear,
          input.endYear,
          initialStatus,
          initialStep,
          initialProgress,
          initialMessage,
          initialInputReq ? JSON.stringify(initialInputReq) : null,
          trimmedKey ?? null,
        ],
      );
      return res.rows[0] ?? null;
    },
    deps.hyperdriveBindings,
  );

  if (!inserted && trimmedKey) {
    const replay = await withTenantDb(
      ctx,
      async (db) => {
        const res = await db.query<ReportTaskDbRow>(
          `SELECT org_id, report_id, run_id, user_id, year,
                  COALESCE(end_year, year) AS end_year,
                  status, current_step, COALESCE(progress_percent, 0) AS progress_percent,
                  status_message, input_request_json, idempotency_key,
                  total_orders, total_units, total_revenue, summary_json,
                  approved_by_user_id, published_at, error_reason, refusal_reason,
                  cancellation_reason, created_at, updated_at
           FROM public.reports
           WHERE org_id = $1 AND idempotency_key = $2
           LIMIT 1`,
          [ctx.orgId, trimmedKey],
        );
        return res.rows[0] ?? null;
      },
      deps.hyperdriveBindings,
    );
    if (replay) {
      return buildTaskPayload(ctx, replay, { idempotentReplay: true });
    }
  }

  if (!inserted) {
    throw new Error("Failed to create sales report task record.");
  }

  const workflow = getWorkflowBinding(deps.workflow);
  try {
    await workflow.create({
      id: reportId,
      params: {
        reportId,
        year: input.startYear,
        endYear: input.endYear,
        confirmLarge: input.confirmLarge === true,
        envelope,
        tier: ctx.tier,
        dbBinding: ctx.dbBinding,
      },
    });
  } catch (err) {
    await withTenantDb(
      ctx,
      async (db) => {
        await db.query(
          `UPDATE public.reports
           SET status = 'failed',
               current_step = 'failed',
               progress_percent = 100,
               error_reason = $3,
               status_message = $3,
               updated_at = NOW()
           WHERE org_id = $1 AND report_id = $2`,
          [
            ctx.orgId,
            reportId,
            err instanceof Error ? err.message : "Failed to start report Workflow.",
          ],
        );
      },
      deps.hyperdriveBindings,
    ).catch(() => {});
    throw err;
  }

  return buildTaskPayload(ctx, inserted);
}

export async function getSalesReportTask(
  ctx: TenantContext,
  taskId: string,
  deps: TaskDeps = {},
): Promise<TaskPayloadResult> {
  const row = await fetchTenantTaskRow(ctx, taskId, deps);
  if (!row) {
    // Identical error for missing or cross-tenant ID so existence is never leaked.
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
  }

  let workflowEngineState: string | null = null;
  try {
    const workflow = getWorkflowBinding(deps.workflow);
    const instance = await workflow.get(row.run_id);
    const wfStatus = await instance.status();
    workflowEngineState = wfStatus.status;
  } catch {
    // Best-effort status inspection; Neon remains source of truth.
  }

  return buildTaskPayload(ctx, row, { workflowEngineState });
}

export async function cancelSalesReportTask(
  ctx: TenantContext,
  taskId: string,
  deps: TaskDeps = {},
): Promise<TaskPayloadResult> {
  const row = await fetchTenantTaskRow(ctx, taskId, deps);
  if (!row) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
  }

  const isStarter = row.user_id === ctx.userId;
  const isAdmin = ADMIN_ROLES.has(ctx.role.toLowerCase());
  if (!isStarter && !isAdmin) {
    throw new TenantAccessError(
      "Forbidden: only the task starter or a company admin/owner can cancel this task.",
    );
  }

  if (row.status === "published") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Cannot cancel an already published report.",
    );
  }

  if (row.status === "cancelled") {
    return buildTaskPayload(ctx, row);
  }

  const workflow = getWorkflowBinding(deps.workflow);
  await terminateWorkflowBestEffort(workflow, row.run_id);

  const reason = `Cancelled by user ${ctx.userId}.`;
  const updated = await withTenantDb(
    ctx,
    async (db) => {
      const res = await db.query<ReportTaskDbRow>(
        `UPDATE public.reports
         SET status = 'cancelled',
             current_step = 'cancelled',
             progress_percent = 100,
             status_message = 'Task cancelled and Workflow terminated.',
             cancellation_reason = $3,
             cancelled_by_user_id = $4,
             cancelled_at = COALESCE(cancelled_at, NOW()),
             input_request_json = NULL,
             updated_at = NOW()
         WHERE org_id = $1 AND report_id = $2 AND status <> 'published'
         RETURNING org_id, report_id, run_id, user_id, year,
                   COALESCE(end_year, year) AS end_year,
                   status, current_step, progress_percent, status_message,
                   input_request_json, idempotency_key, total_orders, total_units,
                   total_revenue, summary_json, approved_by_user_id, published_at,
                   error_reason, refusal_reason, cancellation_reason, created_at, updated_at`,
        [ctx.orgId, row.report_id, reason, ctx.userId],
      );
      return res.rows[0] ?? row;
    },
    deps.hyperdriveBindings,
  );

  return buildTaskPayload(ctx, updated);
}

export async function updateSalesReportTask(
  ctx: TenantContext,
  params: {
    taskId: string;
    action: "accept" | "decline" | "cancel";
    content?: Record<string, unknown>;
  },
  deps: TaskDeps = {},
): Promise<TaskPayloadResult> {
  const row = await fetchTenantTaskRow(ctx, params.taskId, deps);
  if (!row) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Task not found.");
  }

  if (row.status === "published" || row.status === "cancelled" || row.status === "failed" || row.status === "refused") {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `Task is already terminal (${row.status}) and cannot be updated.`,
    );
  }

  const authDb = getWorkflowAuthDb(deps.authDb);
  const callerRole = await checkD1MemberRole(authDb, ctx.userId, ctx.orgId);
  const starterRole =
    row.user_id === ctx.userId
      ? callerRole
      : await checkD1MemberRole(authDb, row.user_id, ctx.orgId);

  const workflow = getWorkflowBinding(deps.workflow);

  // Re-verify live D1 membership for paused tasks; cancel cleanly if starter or caller lost membership.
  if (!callerRole || !starterRole) {
    const cancelReason = !starterRole
      ? "Task cancelled before resume: the caller who started this task is no longer an active member of this company."
      : "Task cancelled before resume: caller is no longer an active member of this company.";
    await terminateWorkflowBestEffort(workflow, row.run_id);
    const cancelled = await withTenantDb(
      ctx,
      async (db) => {
        const res = await db.query<ReportTaskDbRow>(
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
           WHERE org_id = $1 AND report_id = $2 AND status <> 'published'
           RETURNING org_id, report_id, run_id, user_id, year,
                     COALESCE(end_year, year) AS end_year,
                     status, current_step, progress_percent, status_message,
                     input_request_json, idempotency_key, total_orders, total_units,
                     total_revenue, summary_json, approved_by_user_id, published_at,
                     error_reason, refusal_reason, cancellation_reason, created_at, updated_at`,
          [ctx.orgId, row.report_id, cancelReason, ctx.userId],
        );
        return res.rows[0] ?? row;
      },
      deps.hyperdriveBindings,
    );
    return buildTaskPayload(ctx, cancelled);
  }

  if (row.status === "input_required") {
    if (row.user_id !== ctx.userId) {
      throw new TenantAccessError(
        "Forbidden: only the user who started this task in the same company can confirm this elicitation prompt.",
      );
    }

    const confirmed =
      params.action === "accept" && params.content?.confirm !== false;
    const now = new Date().toISOString();
    const instance = await workflow.get(row.run_id);

    if (!confirmed) {
      await terminateWorkflowBestEffort(workflow, row.run_id);
      const cancelReason = "Multi-year report declined during confirmation.";
      const cancelled = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<ReportTaskDbRow>(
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
             WHERE org_id = $1 AND report_id = $2 AND status <> 'published'
             RETURNING org_id, report_id, run_id, user_id, year,
                       COALESCE(end_year, year) AS end_year,
                       status, current_step, progress_percent, status_message,
                       input_request_json, idempotency_key, total_orders, total_units,
                       total_revenue, summary_json, approved_by_user_id, published_at,
                       error_reason, refusal_reason, cancellation_reason, created_at, updated_at`,
            [ctx.orgId, row.report_id, cancelReason, ctx.userId],
          );
          return res.rows[0] ?? row;
        },
        deps.hyperdriveBindings,
      );
      return buildTaskPayload(ctx, cancelled);
    }

    await instance.sendEvent({
      type: REPORT_CONFIRM_EVENT,
      payload: {
        responderUserId: ctx.userId,
        confirmed: true,
        respondedAt: now,
      },
    });

    const resumed = await withTenantDb(
      ctx,
      async (db) => {
        const res = await db.query<ReportTaskDbRow>(
          `UPDATE public.reports
           SET status = 'running',
               current_step = 'confirmed',
               progress_percent = 25,
               status_message = 'Multi-year report confirmed; scanning sales orders.',
               input_request_json = NULL,
               updated_at = NOW()
           WHERE org_id = $1 AND report_id = $2
           RETURNING org_id, report_id, run_id, user_id, year,
                     COALESCE(end_year, year) AS end_year,
                     status, current_step, progress_percent, status_message,
                     input_request_json, idempotency_key, total_orders, total_units,
                     total_revenue, summary_json, approved_by_user_id, published_at,
                     error_reason, refusal_reason, cancellation_reason, created_at, updated_at`,
          [ctx.orgId, row.report_id],
        );
        return res.rows[0] ?? row;
      },
      deps.hyperdriveBindings,
    );
    return buildTaskPayload(ctx, resumed);
  }

  if (row.status === "awaiting_approval") {
    assertAdmin({ ...ctx, role: callerRole as TenantContext["role"] });
    const approved =
      params.action === "accept" && params.content?.confirm !== false;
    const now = new Date().toISOString();
    const instance = await workflow.get(row.run_id);

    if (!approved) {
      await terminateWorkflowBestEffort(workflow, row.run_id);
      const cancelReason = "Report cancelled during approval review.";
      const cancelled = await withTenantDb(
        ctx,
        async (db) => {
          const res = await db.query<ReportTaskDbRow>(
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
             WHERE org_id = $1 AND report_id = $2 AND status <> 'published'
             RETURNING org_id, report_id, run_id, user_id, year,
                       COALESCE(end_year, year) AS end_year,
                       status, current_step, progress_percent, status_message,
                       input_request_json, idempotency_key, total_orders, total_units,
                       total_revenue, summary_json, approved_by_user_id, published_at,
                       error_reason, refusal_reason, cancellation_reason, created_at, updated_at`,
            [ctx.orgId, row.report_id, cancelReason, ctx.userId],
          );
          return res.rows[0] ?? row;
        },
        deps.hyperdriveBindings,
      );
      return buildTaskPayload(ctx, cancelled);
    }

    await instance.sendEvent({
      type: REPORT_APPROVAL_EVENT,
      payload: {
        approverUserId: ctx.userId,
        approvedAt: now,
      },
    });

    const approving = await withTenantDb(
      ctx,
      async (db) => {
        const res = await db.query<ReportTaskDbRow>(
          `UPDATE public.reports
           SET approved_by_user_id = COALESCE(approved_by_user_id, $3),
               approved_at = COALESCE(approved_at, $4::timestamptz),
               status_message = 'Approval sent; publishing report.',
               progress_percent = GREATEST(progress_percent, 90),
               updated_at = NOW()
           WHERE org_id = $1 AND report_id = $2
           RETURNING org_id, report_id, run_id, user_id, year,
                     COALESCE(end_year, year) AS end_year,
                     status, current_step, progress_percent, status_message,
                     input_request_json, idempotency_key, total_orders, total_units,
                     total_revenue, summary_json, approved_by_user_id, published_at,
                     error_reason, refusal_reason, cancellation_reason, created_at, updated_at`,
          [ctx.orgId, row.report_id, ctx.userId, now],
        );
        return res.rows[0] ?? row;
      },
      deps.hyperdriveBindings,
    );
    return buildTaskPayload(ctx, approving);
  }

  return buildTaskPayload(ctx, row);
}

const TaskGetParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(120),
});

const TaskCancelParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(120),
});

const TaskUpdateParamsSchema = z.object({
  taskId: z.string().trim().min(1).max(120),
  action: z.enum(["accept", "decline", "cancel"]).default("accept"),
  content: z.record(z.string(), z.unknown()).optional(),
});

export function registerTaskExtensionAndTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps: TaskDeps = {},
) {
  registerAppResource(
    server,
    "TaskStatus",
    TASK_STATUS_URI,
    {
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: true,
          csp: {
            connectDomains: [],
            resourceDomains: [],
            frameDomains: [],
          },
        },
      },
    },
    async () => ({
      contents: [
        {
          uri: TASK_STATUS_URI,
          mimeType: RESOURCE_MIME_TYPE,
          text: TASK_STATUS_HTML,
          _meta: {
            ui: {
              prefersBorder: true,
              csp: {
                connectDomains: [],
                resourceDomains: [],
                frameDomains: [],
              },
            },
          },
        },
      ],
    }),
  );

  // Register MCP Tasks extension methods (io.modelcontextprotocol/tasks: tasks/get, tasks/cancel, tasks/update)
  const lowLevelServer = server.server;
  lowLevelServer.assertCanSetRequestHandler("tasks/get");
  lowLevelServer.assertCanSetRequestHandler("tasks/cancel");
  lowLevelServer.assertCanSetRequestHandler("tasks/update");

  lowLevelServer.registerCapabilities({
    extensions: {
      [TASKS_EXTENSION_ID]: {
        update: {},
      },
    },
    tasks: {
      cancel: {},
      requests: {
        tools: {
          call: {},
        },
      },
    },
  });

  lowLevelServer.setRequestHandler(
    "tasks/get",
    { params: TaskGetParamsSchema },
    async (params) => {
      const ctx = await resolveCtx();
      const payload = await getSalesReportTask(ctx, params.taskId, deps);
      return {
        ...payload.task,
        progressPercent: payload.progressPercent,
        currentStep: payload.currentStep,
        reportId: payload.reportId,
        runId: payload.runId,
        startYear: payload.startYear,
        endYear: payload.endYear,
        statusMessage: payload.statusMessage,
        inputRequest: payload.inputRequest,
        summary: payload.summary,
        cancellationReason: payload.cancellationReason,
        refusalReason: payload.refusalReason,
        errorReason: payload.errorReason,
        _meta: {
          [RELATED_TASK_META_KEY]: { taskId: payload.task.taskId },
          ui: { resourceUri: TASK_STATUS_URI },
        },
      };
    },
  );

  lowLevelServer.setRequestHandler(
    "tasks/cancel",
    { params: TaskCancelParamsSchema },
    async (params) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Write rate limit exceeded. Wait a moment and retry cancellation.",
        );
      }
      const payload = await cancelSalesReportTask(ctx, params.taskId, deps);
      return {
        ...payload.task,
        progressPercent: payload.progressPercent,
        currentStep: payload.currentStep,
        cancellationReason: payload.cancellationReason,
        _meta: {
          [RELATED_TASK_META_KEY]: { taskId: payload.task.taskId },
          ui: { resourceUri: TASK_STATUS_URI },
        },
      };
    },
  );

  lowLevelServer.setRequestHandler(
    "tasks/update",
    { params: TaskUpdateParamsSchema },
    async (params) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Write rate limit exceeded. Wait a moment and retry task update.",
        );
      }
      const payload = await updateSalesReportTask(ctx, params, deps);
      return {
        ...payload.task,
        progressPercent: payload.progressPercent,
        currentStep: payload.currentStep,
        inputRequest: payload.inputRequest,
        cancellationReason: payload.cancellationReason,
        _meta: {
          [RELATED_TASK_META_KEY]: { taskId: payload.task.taskId },
          ui: { resourceUri: TASK_STATUS_URI },
        },
      };
    },
  );

  // Task-backed report generation tool paired with TaskStatus MCP App widget
  const generateTool = server.registerTool(
    "generate_sales_report",
    {
      description:
        "Generate a multi-stage durable sales report backed by Cloudflare Workflows and MCP Tasks. " +
        "Returns a task handle immediately so clients can poll progress or cancel cleanly. " +
        "Multi-year ranges (end_year > start_year) pause in input_required until confirmed unless confirm_large is true.",
      inputSchema: z.object({
        start_year: z.number().int().min(2000).max(2100).default(2026),
        end_year: z.number().int().min(2000).max(2100).optional(),
        confirm_large: z.boolean().optional(),
        idempotency_key: z.string().trim().min(1).max(120).optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ start_year, end_year, confirm_large, idempotency_key }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const effectiveEndYear = end_year ?? start_year;
      if (effectiveEndYear < start_year) {
        return toolError("end_year must be greater than or equal to start_year.");
      }

      try {
        const payload = await createSalesReportTask(
          ctx,
          {
            startYear: start_year,
            endYear: effectiveEndYear,
            confirmLarge: confirm_large,
            idempotencyKey: idempotency_key,
          },
          deps,
        );
        return {
          structuredContent: payload as unknown as Record<string, unknown>,
          content: [{
            type: "text" as const,
            text: JSON.stringify(payload, null, 2),
          }],
          _meta: {
            [RELATED_TASK_META_KEY]: { taskId: payload.task.taskId },
            ui: { resourceUri: TASK_STATUS_URI },
          },
        };
      } catch (err) {
        return toolError(
          err instanceof Error ? err.message : "Failed to start sales report task.",
        );
      }
    },
  );
  generateTool.execution = { taskSupport: "optional" };

  // Widget & non-Tasks helper tools sharing the exact same server-side tenant checks
  registerAppTool(
    server,
    "respond_report_task",
    {
      description:
        "Submit a confirmation or approval decision for a paused report task belonging to the signed-in company.",
      inputSchema: {
        task_id: z.string().trim().min(1).max(120),
        action: z.enum(["accept", "decline", "cancel"]).default("accept"),
        confirm: z.boolean().default(true),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ task_id, action, confirm }) => {
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        const payload = await updateSalesReportTask(
          ctx,
          { taskId: task_id, action, content: { confirm } },
          deps,
        );
        return {
          structuredContent: payload as unknown as Record<string, unknown>,
          content: [{
            type: "text" as const,
            text: JSON.stringify(payload, null, 2),
          }],
        };
      } catch (err) {
        return toolError(
          err instanceof Error ? err.message : "Failed to update report task.",
        );
      }
    },
  );

  const codec = deps.confirmationCodec ?? createDestructiveStateCodec();

  registerAppTool(
    server,
    "cancel_report_task",
    {
      description:
        "Cancel an in-progress or paused sales report task belonging to the signed-in company and terminate its Workflow. " +
        "Irreversible action: requires explicit user confirmation bound to the exact task_id.",
      inputSchema: z.object({
        task_id: z.string().trim().min(1).max(120),
        confirm_token: z.string().trim().min(1).max(2000).optional(),
        confirm_phrase: z.string().trim().min(1).max(200).optional(),
        use_elicitation: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ task_id, confirm_token, confirm_phrase, use_elicitation }, extra) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      try {
        // Pre-verify task existence, tenant ownership, and authority BEFORE issuing a confirmation challenge.
        const existingRow = await fetchTenantTaskRow(ctx, task_id, deps);
        if (!existingRow) {
          emitAuditLog(
            {
              orgId: ctx.orgId,
              actorId: ctx.userId,
              actorType: "user",
              role: ctx.role,
              tool: "cancel_report_task",
              outcome: "denied",
              durationMs: Date.now() - started,
              requestId: crypto.randomUUID(),
              reason: "Task not found",
            },
            deps.auditSink,
          );
          return toolError("Task not found.");
        }

        const isStarter = existingRow.user_id === ctx.userId;
        const isAdmin = ADMIN_ROLES.has(ctx.role.toLowerCase());
        if (!isStarter && !isAdmin) {
          emitAuditLog(
            {
              orgId: ctx.orgId,
              actorId: ctx.userId,
              actorType: "user",
              role: ctx.role,
              tool: "cancel_report_task",
              outcome: "denied",
              durationMs: Date.now() - started,
              requestId: crypto.randomUUID(),
              reason: "Not starter or company admin",
            },
            deps.auditSink,
          );
          return toolError(
            "Forbidden: only the task starter or a company admin/owner can cancel this task.",
          );
        }

        if (existingRow.status === "published") {
          return toolError("Cannot cancel an already published report.");
        }

        if (existingRow.status === "cancelled") {
          const idempotentPayload = buildTaskPayload(ctx, existingRow);
          return {
            structuredContent: idempotentPayload as unknown as Record<string, unknown>,
            content: [{
              type: "text" as const,
              text: JSON.stringify(idempotentPayload, null, 2),
            }],
          };
        }

        const gate = await enforceDestructiveConfirmation({
          ctx,
          codec,
          toolName: "cancel_report_task",
          args: { task_id },
          expectedPhrase: task_id,
          summaryMessage: `Cancel sales report task "${task_id}" permanently and terminate its running Workflow.`,
          confirmToken: confirm_token,
          confirmPhrase: confirm_phrase,
          useElicitation: use_elicitation,
          mcpReq: (extra as { mcpReq?: { requestState?: <T>() => T | undefined; inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq,
        });

        if (!gate.confirmed) {
          const isErr = "isError" in gate.response && gate.response.isError === true;
          emitAuditLog(
            {
              orgId: ctx.orgId,
              actorId: ctx.userId,
              actorType: "user",
              role: ctx.role,
              tool: "cancel_report_task",
              outcome: isErr ? "denied" : "confirmation_required",
              durationMs: Date.now() - started,
              requestId: crypto.randomUUID(),
              reason: isErr ? "Invalid or unconfirmed cancellation state" : "Awaiting cancellation confirmation",
            },
            deps.auditSink,
          );
          return gate.response as ReturnType<typeof toolError>;
        }

        const payload = await cancelSalesReportTask(ctx, task_id, deps);
        emitAuditLog(
          {
            orgId: ctx.orgId,
            actorId: ctx.userId,
            actorType: "user",
            role: ctx.role,
            tool: "cancel_report_task",
            outcome: "allowed",
            durationMs: Date.now() - started,
            requestId: crypto.randomUUID(),
          },
          deps.auditSink,
        );
        return {
          structuredContent: payload as unknown as Record<string, unknown>,
          content: [{
            type: "text" as const,
            text: JSON.stringify(payload, null, 2),
          }],
        };
      } catch (err) {
        return toolError(
          redactSecrets(err instanceof Error ? err.message : "Failed to cancel report task."),
        );
      }
    },
  );
}
