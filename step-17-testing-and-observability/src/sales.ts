import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import {
  ORDER_FORM_HTML,
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
} from "./generated/widgets";
import {
  publishOutboxEventsToQueue,
  writeOrderEventsToOutbox,
  type EventQueueMessage,
  type EventsDeps,
} from "./events";
import {
  enforceDestructiveConfirmation,
  createDestructiveStateCodec,
  emitAuditLog,
  redactSecrets,
  sanitizeUntrustedText,
  UNTRUSTED_DATA_NOTICE,
  type AuditSink,
  type DestructiveCodecBundle,
} from "./security";
import { enforceWriteRateLimit, type UserStateDeps } from "./rateLimit";
import {
  createTenantEnvelope,
  type TenantContext,
} from "./tenant";
import {
  queryTenant,
  withTenantDb,
  type HyperdriveBindings,
} from "./tenantRouter";

export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: message,
    }],
  };
}

export function parsePositiveId(value: string | number): string | null {
  const normalized = String(value).trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    return null;
  }
  return normalized;
}

export interface CreateOrderItemInput {
  productId: string;
  quantity: number;
}

export interface CreatedOrderResult {
  order_id: string;
  customer_id: string;
  draft_id?: string | null;
  items: Array<{
    product_id: string;
    quantity: number;
    unit_price: string | number;
  }>;
  product_id?: string;
  quantity?: number;
  unit_price?: string | number;
  events_queued?: Array<{
    eventId: string;
    name: string;
    cursor: string;
  }>;
}

/**
 * Validates customer & products under RLS for `ctx.orgId`, checks idempotency if `draftId`
 * is present, and inserts the order + line items + outbox events atomically in one Postgres
 * transaction before publishing committed events onto `EVENTS_QUEUE`.
 */
export async function createTenantOrder(
  ctx: TenantContext,
  input: {
    customerId: string;
    items: CreateOrderItemInput[];
    draftId?: string;
  },
  depsOrBindings?: HyperdriveBindings | EventsDeps,
): Promise<{ alreadySubmitted: boolean; order: CreatedOrderResult } | { error: string }> {
  if (input.items.length === 0) {
    return { error: "Order must include at least one item." };
  }

  const eventsDeps: EventsDeps | undefined =
    depsOrBindings &&
    ("eventsQueue" in depsOrBindings ||
      "hyperdriveBindings" in depsOrBindings ||
      "userState" in depsOrBindings ||
      "authDb" in depsOrBindings ||
      "kv" in depsOrBindings)
      ? (depsOrBindings as EventsDeps)
      : depsOrBindings
        ? { hyperdriveBindings: depsOrBindings as HyperdriveBindings }
        : undefined;
  const hyperdriveBindings = eventsDeps?.hyperdriveBindings;
  const envelope = createTenantEnvelope(ctx);

  let pendingOutboxEvents: EventQueueMessage[] = [];

  const txnResult = await withTenantDb<
    { alreadySubmitted: boolean; order: CreatedOrderResult } | { error: string }
  >(
    ctx,
    async (db) => {
      if (input.draftId) {
        const existing = await db.query<{
          order_id: string;
          customer_id: string;
        }>(
          `SELECT order_id, customer_id::text
           FROM orders
           WHERE org_id = $1 AND draft_id = $2
           LIMIT 1`,
          [ctx.orgId, input.draftId],
        );

        if (existing.rowCount && existing.rowCount > 0) {
          const orderId = existing.rows[0].order_id;
          const itemsRes = await db.query<{
            product_id: string;
            quantity: number;
            unit_price: string | number;
          }>(
            `SELECT product_id::text, quantity, unit_price
             FROM order_items
             WHERE org_id = $1 AND order_id = $2
             ORDER BY order_item_id ASC`,
            [ctx.orgId, orderId],
          );

          const savedItems = itemsRes.rows.map((r) => ({
            product_id: String(r.product_id),
            quantity: Number(r.quantity),
            unit_price: r.unit_price,
          }));

          return {
            alreadySubmitted: true,
            order: {
              order_id: orderId,
              customer_id: existing.rows[0].customer_id,
              draft_id: input.draftId,
              items: savedItems,
              ...(savedItems[0]
                ? {
                    product_id: savedItems[0].product_id,
                    quantity: savedItems[0].quantity,
                    unit_price: savedItems[0].unit_price,
                  }
                : {}),
            },
          };
        }
      }

      const customer = await db.query(
        "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2",
        [ctx.orgId, input.customerId],
      );
      if (customer.rowCount === 0) {
        return { error: "Customer not found." };
      }

      const resolvedLines: Array<{
        product_id: string;
        quantity: number;
        unit_price: string | number;
      }> = [];

      for (const item of input.items) {
        const product = await db.query<{ current_price: string | number }>(
          "SELECT current_price FROM products WHERE org_id = $1 AND product_id = $2",
          [ctx.orgId, item.productId],
        );
        if (product.rowCount === 0) {
          return { error: `Product not found (${item.productId}).` };
        }
        resolvedLines.push({
          product_id: item.productId,
          quantity: item.quantity,
          unit_price: product.rows[0].current_price,
        });
      }

      const orderId = crypto.randomUUID();
      const insertedOrder = await db.query<{ order_date: unknown }>(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date, draft_id)
         VALUES ($1, $2, $3, CURRENT_DATE, $4)
         RETURNING order_date`,
        [ctx.orgId, orderId, input.customerId, input.draftId ?? null],
      );

      for (const line of resolvedLines) {
        await db.query(
          `INSERT INTO order_items
           (org_id, order_id, product_id, unit_price, quantity)
           VALUES ($1, $2, $3, $4, $5)`,
          [ctx.orgId, orderId, line.product_id, line.unit_price, line.quantity],
        );
      }

      const orderDate = formatDate(
        insertedOrder.rows[0]?.order_date ?? new Date().toISOString().slice(0, 10),
      );
      const totalAmount = resolvedLines.reduce(
        (sum, line) => sum + Number(line.unit_price) * Number(line.quantity),
        0,
      );
      const itemCount = resolvedLines.reduce(
        (sum, line) => sum + Number(line.quantity),
        0,
      );

      pendingOutboxEvents = await writeOrderEventsToOutbox(
        db,
        ctx,
        {
          orderId,
          customerId: input.customerId,
          orderDate,
          itemCount,
          total: totalAmount,
        },
        envelope,
      );

      return {
        alreadySubmitted: false,
        order: {
          order_id: orderId,
          customer_id: input.customerId,
          draft_id: input.draftId ?? null,
          items: resolvedLines,
          ...(resolvedLines[0]
            ? {
                product_id: resolvedLines[0].product_id,
                quantity: resolvedLines[0].quantity,
                unit_price: resolvedLines[0].unit_price,
              }
            : {}),
          events_queued: pendingOutboxEvents.map((e) => ({
            eventId: e.eventId,
            name: e.eventName,
            cursor: e.cursor,
          })),
        },
      };
    },
    hyperdriveBindings,
  );

  if ("order" in txnResult && !txnResult.alreadySubmitted && pendingOutboxEvents.length > 0) {
    await publishOutboxEventsToQueue(ctx, pendingOutboxEvents, eventsDeps);
  }

  return txnResult;
}

function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(JSON.stringify({ orderDate, orderId }));
}

function decodeCursor(cursor: string): { orderDate: string; orderId: string } | null {
  try {
    const parsed = JSON.parse(atob(cursor)) as {
      orderDate?: unknown;
      orderId?: unknown;
    };
    if (
      typeof parsed.orderDate === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(parsed.orderDate) &&
      typeof parsed.orderId === "string" &&
      parsed.orderId.length > 0
    ) {
      return { orderDate: parsed.orderDate, orderId: parsed.orderId };
    }
    return null;
  } catch {
    return null;
  }
}

function formatDate(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString().slice(0, 10);
  }
  return String(value).slice(0, 10);
}

async function fetchOverallSummary(
  ctx: TenantContext,
  startDate?: string,
  endDate?: string,
) {
  const conditions = ["o.org_id = $1"];
  const params: unknown[] = [ctx.orgId];

  if (startDate) {
    params.push(startDate);
    conditions.push(`o.order_date >= $${params.length}`);
  }
  if (endDate) {
    params.push(endDate);
    conditions.push(`o.order_date <= $${params.length}`);
  }

  return queryTenant<{ orders: string; units_sold: string; revenue: string }>(
    ctx,
    `SELECT COUNT(DISTINCT o.order_id) AS orders,
            COALESCE(SUM(oi.quantity), 0) AS units_sold,
            COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS revenue
     FROM orders o
     LEFT JOIN order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}`,
    params,
  );
}

function registerWidgetResource(
  server: McpServer,
  title: string,
  uri: string,
  html: string,
) {
  registerAppResource(
    server,
    title,
    uri,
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
          uri,
          mimeType: RESOURCE_MIME_TYPE,
          text: html,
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
}

export interface SalesToolsDeps extends EventsDeps {
  confirmationCodec?: DestructiveCodecBundle;
  auditSink?: AuditSink;
}

export function registerSalesTools(
  server: McpServer,
  resolveCtx: () => Promise<TenantContext>,
  deps?: SalesToolsDeps,
) {
  const codec = deps?.confirmationCodec ?? createDestructiveStateCodec();
  registerWidgetResource(server, "Stockroom Orders Table", ORDERS_TABLE_URI, ORDERS_TABLE_HTML);
  registerWidgetResource(server, "Stockroom Sales Chart", SALES_CHART_URI, SALES_CHART_HTML);
  registerWidgetResource(server, "Stockroom Create Order Form", ORDER_FORM_URI, ORDER_FORM_HTML);

  server.registerTool(
    "describe_schema",
    {
      description: "Describe the Stockroom sales database schema.",
      inputSchema: z.object({ placeholder: z.string().optional() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const ctx = await resolveCtx();
      const rows = await queryTenant(
        ctx,
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public'
         ORDER BY table_name, ordinal_position`,
      );
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ orgId: ctx.orgId, tier: ctx.tier, schema: rows }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      description: "Answer basic sales questions for the signed-in company.",
      inputSchema: z.object({ question: z.string().min(1) }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ question }) => {
      const ctx = await resolveCtx();
      const rows = await fetchOverallSummary(ctx);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ question, results: rows }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "compare_designs",
    {
      description: "Compare normalized and flat database designs.",
      inputSchema: z.object({
        designA: z.string(),
        designB: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ designA, designB }) => {
      await resolveCtx();
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            designA,
            designB,
            comparison: {
              flat: "Simple initially, but causes duplication and anomalies.",
              normalized: "Reduces duplication and supports data integrity.",
            },
          }, null, 2),
        }],
      };
    },
  );

  registerAppTool(
    server,
    "list_orders",
    {
      title: "Orders Table",
      description:
        "List Stockroom orders for the signed-in company with optional date, customer, and product filters and cursor pagination, " +
        "and display them in the interactive OrdersTable widget. Use this whenever the user asks to view, list, or browse orders.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).default(20),
        cursor: z.string().trim().max(300).optional(),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        customer: z.string().trim().min(1).max(100).optional(),
        product: z.string().trim().min(1).max(100).optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_URI,
        },
      },
    },
    async ({ limit, cursor, startDate, endDate, customer, product }) => {
      const ctx = await resolveCtx();
      const conditions = ["o.org_id = $1"];
      const params: unknown[] = [ctx.orgId];

      if (startDate) {
        params.push(startDate);
        conditions.push(`o.order_date >= $${params.length}`);
      }
      if (endDate) {
        params.push(endDate);
        conditions.push(`o.order_date <= $${params.length}`);
      }
      if (customer) {
        const customerId = parsePositiveId(customer);
        if (customerId) {
          params.push(customerId);
          conditions.push(`c.customer_id = $${params.length}`);
        } else {
          params.push(`%${customer}%`);
          conditions.push(`c.customer_name ILIKE $${params.length}`);
        }
      }
      if (product) {
        const productId = parsePositiveId(product);
        if (productId) {
          params.push(productId);
          conditions.push(
            `EXISTS (
               SELECT 1
               FROM order_items oi_filter
               WHERE oi_filter.org_id = o.org_id
                 AND oi_filter.order_id = o.order_id
                 AND oi_filter.product_id = $${params.length}
             )`,
          );
        } else {
          params.push(`%${product}%`);
          conditions.push(
            `EXISTS (
               SELECT 1
               FROM order_items oi_filter
               JOIN products p_filter
                 ON p_filter.org_id = oi_filter.org_id
                AND p_filter.product_id = oi_filter.product_id
               WHERE oi_filter.org_id = o.org_id
                 AND oi_filter.order_id = o.order_id
                 AND p_filter.product_name ILIKE $${params.length}
             )`,
          );
        }
      }

      if (cursor) {
        const decoded = decodeCursor(cursor);
        if (!decoded) {
          return toolError(
            "Invalid pagination cursor. Omit cursor to start from the newest orders.",
          );
        }
        params.push(decoded.orderDate, decoded.orderId);
        const dateParam = params.length - 1;
        const idParam = params.length;
        conditions.push(
          `(o.order_date < $${dateParam} OR (o.order_date = $${dateParam} AND o.order_id < $${idParam}))`,
        );
      }

      params.push(limit + 1);
      const limitParam = params.length;

      const rows = await queryTenant<{
        order_id: string;
        order_date: unknown;
        customer_name: string | null;
        total: string;
      }>(
        ctx,
        `SELECT o.order_id, o.order_date, c.customer_name,
                COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total
         FROM orders o
         LEFT JOIN customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         LEFT JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE ${conditions.join(" AND ")}
         GROUP BY o.org_id, o.order_id, o.order_date, c.customer_name
         ORDER BY o.order_date DESC, o.order_id DESC
         LIMIT $${limitParam}`,
        params,
      );

      const hasMore = rows.length > limit;
      const pageRows = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
        ...row,
        customer_name: row.customer_name ? sanitizeUntrustedText(row.customer_name, 120) : null,
        order_date: formatDate(row.order_date),
      }));
      const last = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && last
        ? encodeCursor(last.order_date, last.order_id)
        : null;

      const payload = {
        orgId: ctx.orgId,
        tier: ctx.tier,
        limit,
        hasMore,
        nextCursor,
        orders: pageRows,
        untrustedFields: ["customer_name"],
        securityNote: UNTRUSTED_DATA_NOTICE,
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

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales Chart",
      description:
        "Get revenue, units sold, and order totals overall or broken down by month, product, or customer for the signed-in company, " +
        "and display the interactive SalesChart widget. Use this whenever the user asks for charts, graphs, revenue totals, or breakdowns.",
      inputSchema: z.object({
        groupBy: z.enum(["overall", "month", "product", "customer"]).default("month"),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_URI,
        },
      },
    },
    async ({ groupBy, startDate, endDate, limit }) => {
      const ctx = await resolveCtx();

      if (groupBy === "overall") {
        const rows = await fetchOverallSummary(ctx, startDate, endDate);
        const payload = {
          orgId: ctx.orgId,
          tier: ctx.tier,
          groupBy,
          summary: rows[0] ?? { orders: "0", units_sold: "0", revenue: "0" },
        };
        return {
          structuredContent: payload,
          content: [{
            type: "text" as const,
            text: JSON.stringify(payload, null, 2),
          }],
        };
      }

      const conditions = ["o.org_id = $1"];
      const params: unknown[] = [ctx.orgId];
      if (startDate) {
        params.push(startDate);
        conditions.push(`o.order_date >= $${params.length}`);
      }
      if (endDate) {
        params.push(endDate);
        conditions.push(`o.order_date <= $${params.length}`);
      }
      params.push(limit);
      const limitParam = params.length;

      let sql: string;
      if (groupBy === "month") {
        sql = `SELECT TO_CHAR(o.order_date, 'YYYY-MM') AS month,
                      COUNT(DISTINCT o.order_id) AS orders,
                      COALESCE(SUM(oi.quantity), 0) AS units_sold,
                      COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS revenue
               FROM orders o
               LEFT JOIN order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE ${conditions.join(" AND ")}
               GROUP BY TO_CHAR(o.order_date, 'YYYY-MM')
               ORDER BY month DESC
               LIMIT $${limitParam}`;
      } else if (groupBy === "product") {
        sql = `SELECT p.product_id, p.product_name,
                      COUNT(DISTINCT o.order_id) AS orders,
                      COALESCE(SUM(oi.quantity), 0) AS units_sold,
                      COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS revenue
               FROM orders o
               JOIN order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               JOIN products p
                 ON p.org_id = oi.org_id AND p.product_id = oi.product_id
               WHERE ${conditions.join(" AND ")}
               GROUP BY p.org_id, p.product_id, p.product_name
               ORDER BY revenue DESC, p.product_id ASC
               LIMIT $${limitParam}`;
      } else {
        sql = `SELECT c.customer_id, c.customer_name,
                      COUNT(DISTINCT o.order_id) AS orders,
                      COALESCE(SUM(oi.quantity), 0) AS units_sold,
                      COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS revenue
               FROM orders o
               JOIN customers c
                 ON c.org_id = o.org_id AND c.customer_id = o.customer_id
               LEFT JOIN order_items oi
                 ON oi.org_id = o.org_id AND oi.order_id = o.order_id
               WHERE ${conditions.join(" AND ")}
               GROUP BY c.org_id, c.customer_id, c.customer_name
               ORDER BY revenue DESC, c.customer_id ASC
               LIMIT $${limitParam}`;
      }

      const rows = await queryTenant(ctx, sql, params);
      const payload = {
        orgId: ctx.orgId,
        tier: ctx.tier,
        groupBy,
        rows,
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

  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Form",
      description:
        "Open the interactive OrderForm widget pre-loaded with the signed-in company's customers and products so the user can pick a customer, " +
        "product, and quantity and create an order directly from chat. Use this whenever the user wants to place, enter, or open a form for a new order.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
    },
    async () => {
      const ctx = await resolveCtx();
      const formData = await withTenantDb(ctx, async (db) => {
        const customersRes = await db.query<{
          customer_id: string;
          customer_name: string;
        }>(
          `SELECT customer_id::text, customer_name
           FROM customers
           WHERE org_id = $1
           ORDER BY customer_name ASC
           LIMIT 50`,
          [ctx.orgId],
        );

        const productsRes = await db.query<{
          product_id: string;
          sku: string | null;
          product_name: string;
          current_price: string;
        }>(
          `SELECT product_id::text, sku, product_name, current_price::text
           FROM products
           WHERE org_id = $1
           ORDER BY product_name ASC
           LIMIT 50`,
          [ctx.orgId],
        );

        const settingsRes = await db.query<{ currency: string }>(
          `SELECT currency FROM company_settings WHERE org_id = $1 LIMIT 1`,
          [ctx.orgId],
        );

        return {
          orgId: ctx.orgId,
          tier: ctx.tier,
          currency: settingsRes.rows[0]?.currency ?? "PKR",
          customers: customersRes.rows,
          products: productsRes.rows,
        };
      });

      return {
        structuredContent: formData,
        content: [{
          type: "text" as const,
          text: JSON.stringify(formData, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      description: "Create an order and its item atomically for the signed-in company.",
      inputSchema: z.object({
        customer_id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
        product_id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
        quantity: z.number().int().min(1).max(10000),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ customer_id, product_id, quantity }) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) {
        emitAuditLog(
          { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "create_order", outcome: "denied", durationMs: Date.now() - started, requestId: crypto.randomUUID(), reason: "Rate limit exceeded" },
          deps?.auditSink,
        );
        return limited;
      }

      const parsedCustomerId = parsePositiveId(customer_id);
      if (!parsedCustomerId) {
        return toolError("Invalid customer_id: provide a positive integer customer ID.");
      }

      const parsedProductId = parsePositiveId(product_id);
      if (!parsedProductId) {
        return toolError("Invalid product_id: provide a positive integer product ID.");
      }

      const outcome = await createTenantOrder(
        ctx,
        {
          customerId: parsedCustomerId,
          items: [{ productId: parsedProductId, quantity }],
        },
        deps,
      );

      if (!("order" in outcome)) {
        emitAuditLog(
          { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "create_order", outcome: "error", durationMs: Date.now() - started, requestId: crypto.randomUUID(), reason: redactSecrets(outcome.error) },
          deps?.auditSink,
        );
        return toolError(redactSecrets(outcome.error));
      }

      emitAuditLog(
        { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "create_order", outcome: "allowed", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
        deps?.auditSink,
      );

      return {
        structuredContent: outcome.order,
        content: [{
          type: "text" as const,
          text: JSON.stringify(outcome.order, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "cancel_order",
    {
      description:
        "Cancel an existing order belonging to the signed-in company. Irreversible action: always requires explicit user confirmation " +
        "bound to the exact order_id (via elicitation or two-call confirm_token + confirm_phrase).",
      inputSchema: z.object({
        order_id: z.string().trim().min(1).max(120),
        reason: z.string().trim().min(3).max(200).default("Cancelled by user"),
        confirm_token: z.string().trim().min(1).max(2000).optional(),
        confirm_phrase: z.string().trim().min(1).max(200).optional(),
        use_elicitation: z.boolean().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    async ({ order_id, reason, confirm_token, confirm_phrase, use_elicitation }, extra) => {
      const started = Date.now();
      const ctx = await resolveCtx();
      const limited = await enforceWriteRateLimit(ctx, deps);
      if (limited) return limited;

      const existing = await queryTenant<{ order_id: string; status: string }>(
        ctx,
        `SELECT order_id, COALESCE(status, 'confirmed') AS status
         FROM orders
         WHERE org_id = $1 AND order_id = $2
         LIMIT 1`,
        [ctx.orgId, order_id],
        deps?.hyperdriveBindings,
      );

      if (existing.length === 0) {
        emitAuditLog(
          { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "cancel_order", outcome: "denied", durationMs: Date.now() - started, requestId: crypto.randomUUID(), reason: "Order not found" },
          deps?.auditSink,
        );
        return toolError("Order not found.");
      }

      if (existing[0].status === "cancelled") {
        return toolError(`Order ${order_id} is already cancelled.`);
      }

      const gate = await enforceDestructiveConfirmation({
        ctx,
        codec,
        toolName: "cancel_order",
        args: { order_id, reason },
        expectedPhrase: order_id,
        summaryMessage: `Cancel order "${order_id}" (${sanitizeUntrustedText(reason, 120)}) permanently for your company.`,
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
            tool: "cancel_order",
            outcome: isErr ? "denied" : "confirmation_required",
            durationMs: Date.now() - started,
            requestId: crypto.randomUUID(),
            reason: isErr ? "Invalid or unconfirmed confirmation state" : "Awaiting destructive confirmation",
          },
          deps?.auditSink,
        );
        return gate.response as ReturnType<typeof toolError>;
      }

      await withTenantDb(
        ctx,
        async (db) => {
          await db.query(
            `UPDATE public.orders
             SET status = 'cancelled',
                 cancelled_at = NOW(),
                 cancelled_by_user_id = $3,
                 cancellation_reason = $4
             WHERE org_id = $1 AND order_id = $2`,
            [ctx.orgId, order_id, ctx.userId, sanitizeUntrustedText(reason, 200)],
          );
        },
        deps?.hyperdriveBindings,
      );

      emitAuditLog(
        { orgId: ctx.orgId, actorId: ctx.userId, actorType: "user", role: ctx.role, tool: "cancel_order", outcome: "allowed", durationMs: Date.now() - started, requestId: crypto.randomUUID() },
        deps?.auditSink,
      );

      const payload = {
        cancelled: true,
        order_id,
        orgId: ctx.orgId,
        confirmationMethod: gate.method,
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
}
