import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { withSpan } from "./observability";
import { checkActivePlanForJob } from "./billing";
import { enforceWriteRateLimit, type UserStateDeps } from "./rateLimit";
import {
  createDestructiveStateCodec,
  emitAuditLog,
  enforceDestructiveConfirmation,
  neutralizeCsvFormula,
  sanitizeUntrustedText,
  UNTRUSTED_DATA_NOTICE,
  type AuditSink,
  type DestructiveCodecBundle,
} from "./security";
import {
  createTenantEnvelope,
  normalizeRole,
  type TenantContext,
  type TenantDbBinding,
  type TenantTier,
} from "./tenant";
import { withTenantDb, type HyperdriveBindings } from "./tenantRouter";

export const MAIN_IMPORT_QUEUE = "learn-mcp-step-20-order-imports";
export const DLQ_IMPORT_QUEUE = "learn-mcp-step-20-order-imports-dlq";
export const MAX_CSV_CHARS = 100_000;
export const MAX_IMPORT_ROWS = 500;
export const IMPORT_BATCH_SIZE = 50;
export const MAX_FAILURE_SAMPLE = 10;

const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "member"]);
const REQUIRED_HEADERS = [
  "customer_email",
  "product_name",
  "quantity",
  "order_date",
] as const;

export interface ParsedCsvRow {
  rowNumber: number;
  customerEmail: string;
  productName: string;
  quantityRaw: string;
  orderDateRaw: string;
  rawPreview: string;
}

export const parsedCsvRowSchema = z.object({
  rowNumber: z.number().int().positive(),
  customerEmail: z.string().max(200),
  productName: z.string().max(200),
  quantityRaw: z.string().max(40),
  orderDateRaw: z.string().max(40),
  rawPreview: z.string().max(180),
});

export const importBatchMessageSchema = z.object({
  kind: z.literal("order-import-batch"),
  importId: z.string().min(1).max(120),
  envelope: z.object({
    orgId: z.string().min(1).max(120),
    userId: z.string().min(1).max(120),
    requestId: z.string().min(1).max(120),
  }),
  tier: z.enum(["shared", "enterprise"]),
  dbBinding: z.enum(["HYPERDRIVE", "HYPERDRIVE_ENTERPRISE"]),
  rows: z.array(parsedCsvRowSchema).min(1).max(IMPORT_BATCH_SIZE),
});

export type ImportBatchMessage = z.infer<typeof importBatchMessageSchema>;

export interface OrderImportQueueLike {
  sendBatch(messages: Array<{ body: ImportBatchMessage }>): Promise<void>;
}

export interface ImportToolsDeps extends UserStateDeps {
  queue?: OrderImportQueueLike;
  hyperdriveBindings?: HyperdriveBindings;
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
}

export interface QueueMessageLike<T = unknown> {
  id: string;
  attempts?: number;
  body: T;
  ack(): void;
  retry(): void;
}

export interface QueueBatchLike<T = unknown> {
  queue: string;
  messages: readonly QueueMessageLike<T>[];
}

export interface ImportConsumerDeps {
  authDb?: D1Database;
  hyperdriveBindings?: HyperdriveBindings;
  onBeforeRowBatchWrite?: (message: ImportBatchMessage) => Promise<void> | void;
}

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: message,
    }],
  };
}

function splitCsvLine(line: string): string[] | null {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }
    if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }

  if (inQuotes) {
    return null;
  }
  fields.push(current.trim());
  return fields;
}

/**
 * Validates CSV size, header names, and splits non-empty lines while preserving 1-based data row numbers.
 */
export function parseOrderCsv(csvText: string):
  | { ok: true; rows: ParsedCsvRow[] }
  | { ok: false; error: string } {
  if (csvText.length > MAX_CSV_CHARS) {
    return {
      ok: false,
      error:
        `CSV payload exceeds ${MAX_CSV_CHARS.toLocaleString()} characters (${csvText.length.toLocaleString()} chars). ` +
        "Split the upload into smaller batches now (large direct uploads will move to the MCP File Uploads extension when clients support it).",
    };
  }

  const lines = csvText
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return {
      ok: false,
      error:
        "CSV must include a header row (`customer_email,product_name,quantity,order_date`) followed by at least one order row.",
    };
  }

  const headerFields = splitCsvLine(lines[0]);
  if (!headerFields) {
    return { ok: false, error: "Malformed CSV header: unmatched quote." };
  }

  const normalizedHeaders = headerFields.map((h) => h.toLowerCase());
  const expected = REQUIRED_HEADERS.join(",");
  if (normalizedHeaders.join(",") !== expected) {
    return {
      ok: false,
      error: `Invalid CSV header. Expected exact columns \`${expected}\`, got \`${normalizedHeaders.join(",")}\`.`,
    };
  }

  if (lines.length - 1 > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      error: `CSV contains ${lines.length - 1} rows, exceeding the ${MAX_IMPORT_ROWS}-row limit per tool call.`,
    };
  }

  const rows: ParsedCsvRow[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const cols = splitCsvLine(rawLine);
    const preview = neutralizeCsvFormula(rawLine.slice(0, 160));
    if (!cols || cols.length !== REQUIRED_HEADERS.length) {
      rows.push({
        rowNumber: i,
        customerEmail: "",
        productName: "",
        quantityRaw: cols ? (cols[2] ?? "") : "MALFORMED_CSV",
        orderDateRaw: "",
        rawPreview: preview,
      });
      continue;
    }

    rows.push({
      rowNumber: i,
      customerEmail: sanitizeUntrustedText(cols[0], 180),
      productName: sanitizeUntrustedText(cols[1], 180),
      quantityRaw: sanitizeUntrustedText(cols[2], 32),
      orderDateRaw: sanitizeUntrustedText(cols[3], 32),
      rawPreview: preview,
    });
  }

  return { ok: true, rows };
}

function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const [y, m, d] = value.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function validateImportRow(row: ParsedCsvRow):
  | { ok: true; customerEmail: string; productName: string; quantity: number; orderDate: string }
  | { ok: false; reason: string } {
  if (row.quantityRaw === "MALFORMED_CSV" || (!row.customerEmail && !row.productName && !row.orderDateRaw)) {
    return {
      ok: false,
      reason: "Malformed CSV row: expected 4 columns (customer_email, product_name, quantity, order_date).",
    };
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.customerEmail)) {
    return { ok: false, reason: `Invalid customer_email: "${row.customerEmail}".` };
  }
  if (!row.productName.trim()) {
    return { ok: false, reason: "Missing product_name." };
  }
  if (!/^[1-9]\d*$/.test(row.quantityRaw)) {
    return { ok: false, reason: `Invalid quantity "${row.quantityRaw}": must be an integer >= 1.` };
  }
  const quantity = Number(row.quantityRaw);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
    return { ok: false, reason: `Quantity ${row.quantityRaw} out of allowed range (1..10000).` };
  }
  if (!isValidIsoDate(row.orderDateRaw)) {
    return { ok: false, reason: `Invalid order_date "${row.orderDateRaw}": expected valid YYYY-MM-DD date.` };
  }
  return {
    ok: true,
    customerEmail: row.customerEmail.trim().toLowerCase(),
    productName: row.productName.trim(),
    quantity,
    orderDate: row.orderDateRaw,
  };
}

function getQueueBinding(override?: OrderImportQueueLike): OrderImportQueueLike {
  if (override) return override;
  const workerEnv = env as unknown as { ORDER_IMPORTS_QUEUE?: OrderImportQueueLike };
  if (!workerEnv.ORDER_IMPORTS_QUEUE) {
    throw new Error("ORDER_IMPORTS_QUEUE binding is not configured.");
  }
  return workerEnv.ORDER_IMPORTS_QUEUE;
}

function getConsumerAuthDb(override?: D1Database): D1Database {
  if (override) return override;
  const workerEnv = env as unknown as { learn_mcp_step_20_auth: D1Database };
  return workerEnv.learn_mcp_step_20_auth;
}

async function recalculateImportSummary(
  db: { query: <R = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: R[]; rowCount: number | null }> },
  orgId: string,
  importId: string,
) {
  const countsRes = await db.query<{ done_rows: number; failed_rows: number }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'done')::int AS done_rows,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_rows
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  const doneRows = Number(countsRes.rows[0]?.done_rows ?? 0);
  const failedRows = Number(countsRes.rows[0]?.failed_rows ?? 0);

  await db.query(
    `UPDATE public.imports
     SET done_rows = $3::int,
         failed_rows = $4::int,
         status = CASE
           WHEN status = 'refused' THEN 'refused'
           WHEN ($3::int + $4::int) >= total_rows THEN 'completed'
           ELSE 'processing'
         END,
         updated_at = NOW()
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, doneRows, failedRows],
  );
}

/**
 * Processes a Cloudflare Queue batch for `learn-mcp-step-12-order-imports` or its DLQ
 * `learn-mcp-step-12-order-imports-dlq` with tenant re-verification and per-row idempotency.
 */
export async function handleImportQueueBatch(
  batch: QueueBatchLike,
  deps: ImportConsumerDeps = {},
): Promise<void> {
  return withSpan(
    {
      span: "queue.import.batch",
      attributes: { queue: batch.queue, messageCount: batch.messages.length },
    },
    async () => {
      const isDlq = batch.queue === DLQ_IMPORT_QUEUE || batch.queue.endsWith("-dlq");
      const authDb = getConsumerAuthDb(deps.authDb);

  for (const message of batch.messages) {
    const parsed = importBatchMessageSchema.safeParse(message.body);
    if (!parsed.success) {
      // Malformed message shape is a permanent error; acknowledge so poison messages do not retry forever.
      message.ack();
      continue;
    }

    const payload = parsed.data;
    const tenantCtx: TenantContext = {
      orgId: payload.envelope.orgId,
      userId: payload.envelope.userId,
      role: "member",
      tier: payload.tier as TenantTier,
      dbBinding: payload.dbBinding as TenantDbBinding,
    };

    try {
      if (isDlq) {
        await withTenantDb(
          tenantCtx,
          async (db) => {
            const importRes = await db.query<{ status: string }>(
              `SELECT status FROM public.imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
              [tenantCtx.orgId, payload.importId],
            );
            if (!importRes.rowCount || importRes.rows[0].status === "refused") {
              return;
            }

            for (const row of payload.rows) {
              await db.query(
                `INSERT INTO public.import_row_results
                   (org_id, import_id, row_number, status, error_reason, raw_preview, updated_at)
                 VALUES ($1, $2, $3, 'failed', $4, $5, NOW())
                 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
                [
                  tenantCtx.orgId,
                  payload.importId,
                  row.rowNumber,
                  "Message exhausted queue retries and moved to dead-letter queue.",
                  row.rawPreview,
                ],
              );
            }

            await recalculateImportSummary(db, tenantCtx.orgId, payload.importId);
          },
          deps.hyperdriveBindings,
        );
        message.ack();
        continue;
      }

      // 1. Re-check live authority in D1 before touching Neon for this batch.
      const membership = await authDb
        .prepare(
          `SELECT role
           FROM member
           WHERE userId = ? AND organizationId = ?`,
        )
        .bind(payload.envelope.userId, payload.envelope.orgId)
        .first<{ role: string }>();

      const normalizedRole = membership ? normalizeRole(membership.role) : null;
      const rawRoleLower = membership ? String(membership.role ?? "").toLowerCase() : "";
      const hasImportAuthority =
        membership !== null &&
        normalizedRole !== null &&
        ALLOWED_IMPORT_ROLES.has(rawRoleLower);

      if (!hasImportAuthority) {
        await withTenantDb(
          tenantCtx,
          async (db) => {
            await db.query(
              `UPDATE public.imports
               SET status = 'refused',
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND import_id = $2`,
              [
                tenantCtx.orgId,
                payload.importId,
                "Import stopped: initiating user is no longer an active authorized member of this company.",
              ],
            );
          },
          deps.hyperdriveBindings,
        );
        message.ack();
        continue;
      }

      const planCheck = await checkActivePlanForJob(tenantCtx, {
        hyperdriveBindings: deps.hyperdriveBindings,
      });
      if (!planCheck.active) {
        await withTenantDb(
          tenantCtx,
          async (db) => {
            await db.query(
              `UPDATE public.imports
               SET status = 'refused',
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND import_id = $2`,
              [tenantCtx.orgId, payload.importId, planCheck.reason],
            );
          },
          deps.hyperdriveBindings,
        );
        message.ack();
        continue;
      }

      if (deps.onBeforeRowBatchWrite) {
        await deps.onBeforeRowBatchWrite(payload);
      }

      await withTenantDb(
        tenantCtx,
        async (db) => {
          const importRes = await db.query<{ status: string }>(
            `SELECT status
             FROM public.imports
             WHERE org_id = $1 AND import_id = $2
             LIMIT 1`,
            [tenantCtx.orgId, payload.importId],
          );

          if (!importRes.rowCount || importRes.rows[0].status === "refused") {
            return;
          }

          for (const row of payload.rows) {
            const check = validateImportRow(row);
            if (!check.ok) {
              await db.query(
                `INSERT INTO public.import_row_results
                   (org_id, import_id, row_number, status, error_reason, raw_preview, updated_at)
                 VALUES ($1, $2, $3, 'failed', $4, $5, NOW())
                 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
                [
                  tenantCtx.orgId,
                  payload.importId,
                  row.rowNumber,
                  check.reason,
                  row.rawPreview,
                ],
              );
              continue;
            }

            const customerRes = await db.query<{ customer_id: string }>(
              `SELECT customer_id::text
               FROM public.customers
               WHERE org_id = $1 AND LOWER(customer_email) = $2
               LIMIT 1`,
              [tenantCtx.orgId, check.customerEmail],
            );
            if (!customerRes.rowCount) {
              await db.query(
                `INSERT INTO public.import_row_results
                   (org_id, import_id, row_number, status, error_reason, raw_preview, updated_at)
                 VALUES ($1, $2, $3, 'failed', $4, $5, NOW())
                 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
                [
                  tenantCtx.orgId,
                  payload.importId,
                  row.rowNumber,
                  `Customer email "${check.customerEmail}" not found in company.`,
                  row.rawPreview,
                ],
              );
              continue;
            }

            const productRes = await db.query<{ product_id: string; current_price: string | number }>(
              `SELECT product_id::text, current_price
               FROM public.products
               WHERE org_id = $1
                 AND (LOWER(product_name) = LOWER($2) OR LOWER(COALESCE(sku, '')) = LOWER($2))
               LIMIT 1`,
              [tenantCtx.orgId, check.productName],
            );
            if (!productRes.rowCount) {
              await db.query(
                `INSERT INTO public.import_row_results
                   (org_id, import_id, row_number, status, error_reason, raw_preview, updated_at)
                 VALUES ($1, $2, $3, 'failed', $4, $5, NOW())
                 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
                [
                  tenantCtx.orgId,
                  payload.importId,
                  row.rowNumber,
                  `Product "${check.productName}" not found in company catalog.`,
                  row.rawPreview,
                ],
              );
              continue;
            }

            const candidateOrderId = crypto.randomUUID();
            const insertedOrder = await db.query<{ order_id: string }>(
              `INSERT INTO public.orders
                 (org_id, order_id, customer_id, order_date, import_id, import_row)
               VALUES ($1, $2, $3, $4::date, $5, $6)
               ON CONFLICT (org_id, import_id, import_row)
                 WHERE import_id IS NOT NULL AND import_row IS NOT NULL
                 DO NOTHING
               RETURNING order_id`,
              [
                tenantCtx.orgId,
                candidateOrderId,
                customerRes.rows[0].customer_id,
                check.orderDate,
                payload.importId,
                row.rowNumber,
              ],
            );

            if (insertedOrder.rowCount && insertedOrder.rowCount > 0) {
              const savedOrderId = insertedOrder.rows[0].order_id;
              await db.query(
                `INSERT INTO public.order_items
                   (org_id, order_id, product_id, unit_price, quantity)
                 VALUES ($1, $2, $3, $4, $5)`,
                [
                  tenantCtx.orgId,
                  savedOrderId,
                  productRes.rows[0].product_id,
                  productRes.rows[0].current_price,
                  check.quantity,
                ],
              );

              await db.query(
                `INSERT INTO public.import_row_results
                   (org_id, import_id, row_number, status, order_id, raw_preview, updated_at)
                 VALUES ($1, $2, $3, 'done', $4, $5, NOW())
                 ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
                [
                  tenantCtx.orgId,
                  payload.importId,
                  row.rowNumber,
                  savedOrderId,
                  row.rawPreview,
                ],
              );
            }
          }

          await recalculateImportSummary(db, tenantCtx.orgId, payload.importId);
        },
        deps.hyperdriveBindings,
      );

      message.ack();
    } catch {
      // Transient infrastructure/DB failure: request queue retry (up to max_retries, then DLQ).
      message.retry();
    }
  }
    },
  );
}

export function registerImportTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps: ImportToolsDeps = {},
) {
  server.registerTool(
    "bulk_import_orders",
    {
      description:
        "Validate a CSV (`customer_email,product_name,quantity,order_date`, max 500 rows / 100,000 chars), record a queued import for the signed-in company, " +
        "enqueue row batches onto Cloudflare Queues with a tenant envelope for idempotent background processing, and immediately return an importId for get_import_status.",
      inputSchema: z.object({
        csv: z
          .string()
          .trim()
          .min(1)
          .max(MAX_CSV_CHARS)
          .describe("CSV text starting with header: customer_email,product_name,quantity,order_date"),
        replace_existing: z
          .boolean()
          .default(false)
          .describe("If true, marks import as replacing pending draft batches and requires explicit confirmation."),
        confirm_token: z.string().trim().min(1).max(2000).optional(),
        confirm_phrase: z.string().trim().min(1).max(200).optional(),
        use_elicitation: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ csv, replace_existing, confirm_token, confirm_phrase, use_elicitation }, extra) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const parsed = parseOrderCsv(csv);
      if (!parsed.ok) {
        return toolError(parsed.error);
      }

      if (replace_existing) {
        const codec = deps.confirmationCodec ?? createDestructiveStateCodec();
        const gate = await enforceDestructiveConfirmation({
          ctx,
          codec,
          toolName: "bulk_import_orders",
          args: { replace_existing: true, rowCount: parsed.rows.length },
          expectedPhrase: "REPLACE",
          summaryMessage: `Run destructive CSV bulk import (replace mode) with ${parsed.rows.length} rows.`,
          confirmToken: confirm_token,
          confirmPhrase: confirm_phrase,
          useElicitation: use_elicitation,
          mcpReq: (extra as { mcpReq?: { requestState?: <T>() => T | undefined; inputResponses?: Record<string, unknown> } } | undefined)?.mcpReq,
        });
        if (!gate.confirmed) {
          emitAuditLog(
            { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "bulk_import_orders", outcome: "confirmation_required", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
            deps.auditSink,
          );
          return gate.response as ReturnType<typeof toolError>;
        }
      }

      const importId = crypto.randomUUID();
      await withTenantDb(
        ctx,
        async (db) => {
          await db.query(
            `INSERT INTO public.imports
               (org_id, import_id, user_id, status, total_rows, done_rows, failed_rows)
             VALUES ($1, $2, $3, 'queued', $4, 0, 0)`,
            [ctx.orgId, importId, ctx.userId, parsed.rows.length],
          );
        },
        deps.hyperdriveBindings,
      );

      const queue = getQueueBinding(deps.queue);
      const messages: Array<{ body: ImportBatchMessage }> = [];
      for (let i = 0; i < parsed.rows.length; i += IMPORT_BATCH_SIZE) {
        const chunk = parsed.rows.slice(i, i + IMPORT_BATCH_SIZE);
        messages.push({
          body: {
            kind: "order-import-batch",
            importId,
            envelope: createTenantEnvelope(ctx),
            tier: ctx.tier,
            dbBinding: ctx.dbBinding,
            rows: chunk,
          },
        });
      }

      try {
        for (let i = 0; i < messages.length; i += 100) {
          await queue.sendBatch(messages.slice(i, i + 100));
        }
      } catch (err) {
        await withTenantDb(
          ctx,
          async (db) => {
            await db.query(
              `UPDATE public.imports
               SET status = 'failed',
                   refusal_reason = $3,
                   updated_at = NOW()
               WHERE org_id = $1 AND import_id = $2`,
              [
                ctx.orgId,
                importId,
                err instanceof Error ? err.message : "Failed to enqueue import batches.",
              ],
            );
          },
          deps.hyperdriveBindings,
        ).catch(() => {});
        return toolError("Failed to enqueue import batches. Try again in a moment.");
      }

      const result = {
        importId,
        orgId: ctx.orgId,
        tier: ctx.tier,
        status: "queued",
        totalRows: parsed.rows.length,
        batchesQueued: messages.length,
        nextStep: `Poll get_import_status with import_id="${importId}" to check done/failed rows.`,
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

  server.registerTool(
    "get_import_status",
    {
      description:
        "Check progress for one of your own queued bulk order imports (status, rows done, failed rows with reasons, and whether processing finished).",
      inputSchema: z.object({
        import_id: z.string().trim().min(1).max(120),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ import_id }) => {
      const ctx = await resolveCtx();
      const summary = await withTenantDb(
        ctx,
        async (db) => {
          const impRes = await db.query<{
            import_id: string;
            status: string;
            total_rows: number;
            done_rows: number;
            failed_rows: number;
            refusal_reason: string | null;
            updated_at: string;
          }>(
            `SELECT import_id, status, total_rows, done_rows, failed_rows, refusal_reason, updated_at
             FROM public.imports
             WHERE org_id = $1 AND import_id = $2 AND user_id = $3
             LIMIT 1`,
            [ctx.orgId, import_id, ctx.userId],
          );

          if (!impRes.rowCount) {
            return null;
          }

          const imp = impRes.rows[0];
          const errRes = await db.query<{
            row_number: number;
            error_reason: string | null;
            raw_preview: string | null;
          }>(
            `SELECT row_number, error_reason, raw_preview
             FROM public.import_row_results
             WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
             ORDER BY row_number ASC
             LIMIT $3`,
            [ctx.orgId, import_id, MAX_FAILURE_SAMPLE + 1],
          );

          const hasMoreFailures = errRes.rows.length > MAX_FAILURE_SAMPLE;
          const failures = errRes.rows.slice(0, MAX_FAILURE_SAMPLE).map((r) => ({
            rowNumber: Number(r.row_number),
            reason: sanitizeUntrustedText(r.error_reason ?? "Unknown error", 240),
            rawPreview: neutralizeCsvFormula(r.raw_preview ?? ""),
          }));

          const totalRows = Number(imp.total_rows);
          const doneRows = Number(imp.done_rows);
          const failedRows = Number(imp.failed_rows);
          const finished =
            imp.status === "completed" ||
            imp.status === "refused" ||
            imp.status === "failed";

          return {
            importId: imp.import_id,
            orgId: ctx.orgId,
            tier: ctx.tier,
            status: imp.status,
            finished,
            totalRows,
            doneRows,
            failedRows,
            remainingRows: finished ? 0 : Math.max(0, totalRows - doneRows - failedRows),
            refusalReason: imp.refusal_reason,
            failures,
            hasMoreFailures,
            updatedAt: imp.updated_at,
            untrustedFields: ["failures[].rawPreview"],
            securityNote: UNTRUSTED_DATA_NOTICE,
          };
        },
        deps.hyperdriveBindings,
      );

      if (!summary) {
        return toolError("Import not found for your user in this company.");
      }

      return {
        structuredContent: summary,
        content: [{
          type: "text" as const,
          text: JSON.stringify(summary, null, 2),
        }],
      };
    },
  );
}
