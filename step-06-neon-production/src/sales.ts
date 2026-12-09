import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "pg";
import { env } from "cloudflare:workers";

function toolError(message: string) {
  return {
    isError: true as const,
    content: [{
      type: "text" as const,
      text: message,
    }],
  };
}

function parsePositiveId(value: string | number): string | null {
  const normalized = String(value).trim();
  if (!/^[1-9]\d*$/.test(normalized)) {
    return null;
  }
  return normalized;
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

export async function withOrg<T>(
  orgId: string,
  work: (db: Client) => Promise<T>,
): Promise<T> {
  const db = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
  });

  try {
    await db.connect();
    await db.query("BEGIN");
    await db.query(
      "SELECT set_config('app.current_org_id', $1, true)",
      [orgId],
    );
    const result = await work(db);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
}

async function query<T>(
  sql: string,
  values: unknown[] = [],
  orgId: string,
): Promise<T[]> {
  return withOrg(orgId, async (db) => {
    const result = await db.query(sql, values);
    return result.rows as T[];
  });
}

async function fetchOverallSummary(
  orgId: string,
  startDate?: string,
  endDate?: string,
) {
  const conditions = ["o.org_id = $1"];
  const params: unknown[] = [orgId];

  if (startDate) {
    params.push(startDate);
    conditions.push(`o.order_date >= $${params.length}`);
  }
  if (endDate) {
    params.push(endDate);
    conditions.push(`o.order_date <= $${params.length}`);
  }

  return query<{ orders: string; units_sold: string; revenue: string }>(
    `SELECT COUNT(DISTINCT o.order_id) AS orders,
            COALESCE(SUM(oi.quantity), 0) AS units_sold,
            COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS revenue
     FROM orders o
     LEFT JOIN order_items oi
       ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}`,
    params,
    orgId,
  );
}

export function registerSalesTools(
  server: McpServer,
  getOrgId: () => Promise<string>,
) {
  server.registerTool(
    "describe_schema",
    {
      description: "Describe the Stockroom sales database schema.",
      inputSchema: { placeholder: z.string().optional() },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async () => {
      const orgId = await getOrgId();
      const rows = await query(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public'
         ORDER BY table_name, ordinal_position`,
        [],
        orgId,
      );
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ orgId, schema: rows }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      description: "Answer basic sales questions for the signed-in company.",
      inputSchema: { question: z.string().min(1) },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ question }) => {
      const orgId = await getOrgId();
      const rows = await fetchOverallSummary(orgId);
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
      inputSchema: {
        designA: z.string(),
        designB: z.string(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ designA, designB }) => ({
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
    }),
  );

  server.registerTool(
    "list_orders",
    {
      description:
        "List company orders with optional date, customer, and product filters and cursor pagination.",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(20),
        cursor: z.string().optional(),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        customer: z.string().trim().min(1).optional(),
        product: z.string().trim().min(1).optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ limit, cursor, startDate, endDate, customer, product }) => {
      const orgId = await getOrgId();
      const conditions = ["o.org_id = $1"];
      const params: unknown[] = [orgId];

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
          return toolError("Invalid pagination cursor. Omit cursor to start from the newest orders.");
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

      const rows = await query<{
        order_id: string;
        order_date: unknown;
        customer_name: string | null;
        total: string;
      }>(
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
        orgId,
      );

      const hasMore = rows.length > limit;
      const pageRows = (hasMore ? rows.slice(0, limit) : rows).map((row) => ({
        ...row,
        order_date: formatDate(row.order_date),
      }));
      const last = pageRows[pageRows.length - 1];
      const nextCursor = hasMore && last
        ? encodeCursor(last.order_date, last.order_id)
        : null;

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({
            limit,
            hasMore,
            nextCursor,
            orders: pageRows,
          }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      description:
        "Get sales totals overall or broken down by month, product, or customer for the signed-in company.",
      inputSchema: {
        groupBy: z.enum(["overall", "month", "product", "customer"]).default("overall"),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    async ({ groupBy, startDate, endDate, limit }) => {
      const orgId = await getOrgId();

      if (groupBy === "overall") {
        const rows = await fetchOverallSummary(orgId, startDate, endDate);
        return {
          content: [{
            type: "text" as const,
            text: JSON.stringify({ groupBy, summary: rows[0] ?? {} }, null, 2),
          }],
        };
      }

      const conditions = ["o.org_id = $1"];
      const params: unknown[] = [orgId];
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

      const rows = await query(sql, params, orgId);
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ groupBy, rows }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      description: "Create an order and its item atomically for the signed-in company.",
      inputSchema: {
        customer_id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
        product_id: z.union([z.number().int().positive(), z.string().trim().min(1)]),
        quantity: z.number().int().min(1).max(10000),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    async ({ customer_id, product_id, quantity }) => {
      const parsedCustomerId = parsePositiveId(customer_id);
      if (!parsedCustomerId) {
        return toolError("Invalid customer_id: provide a positive integer customer ID.");
      }

      const parsedProductId = parsePositiveId(product_id);
      if (!parsedProductId) {
        return toolError("Invalid product_id: provide a positive integer product ID.");
      }

      const orgId = await getOrgId();
      const orderId = crypto.randomUUID();
      const outcome = await withOrg(orgId, async (db) => {
        const customer = await db.query(
          "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2",
          [orgId, parsedCustomerId],
        );
        if (customer.rowCount === 0) {
          return { error: "Customer not found." };
        }

        const product = await db.query(
          "SELECT current_price FROM products WHERE org_id = $1 AND product_id = $2",
          [orgId, parsedProductId],
        );
        if (product.rowCount === 0) {
          return { error: "Product not found." };
        }

        const price = product.rows[0].current_price;
        await db.query(
          "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, CURRENT_DATE)",
          [orgId, orderId, parsedCustomerId],
        );
        await db.query(
          `INSERT INTO order_items
           (org_id, order_id, product_id, unit_price, quantity)
           VALUES ($1, $2, $3, $4, $5)`,
          [orgId, orderId, parsedProductId, price, quantity],
        );
        return {
          order: {
            order_id: orderId,
            customer_id: parsedCustomerId,
            product_id: parsedProductId,
            quantity,
            unit_price: price,
          },
        };
      });

      if ("error" in outcome && typeof outcome.error === "string") {
        return toolError(outcome.error);
      }

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(outcome.order, null, 2),
        }],
      };
    },
  );
}
