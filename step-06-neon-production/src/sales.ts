

import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "pg";
import { env } from "cloudflare:workers";

async function withOrg<T>(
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

export function registerSalesTools(
  server: McpServer,
  getOrgId: () => Promise<string>,
) {
  server.registerTool(
    "describe_schema",
    {
      description: "Describe the Stockroom sales database schema.",
      inputSchema: { placeholder: z.string().optional() },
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
    },
    async ({ question }) => {
      const orgId = await getOrgId();
      const rows = await query(
        `SELECT COUNT(DISTINCT order_id) AS orders,
                COALESCE(SUM(quantity), 0) AS units_sold,
                COALESCE(SUM(quantity * unit_price), 0) AS revenue
         FROM order_items
         WHERE org_id = $1`,
        [orgId],
        orgId,
      );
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
      description: "List company orders with pagination.",
      inputSchema: {
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      },
    },
    async ({ limit, offset }) => {
      const orgId = await getOrgId();
      const rows = await query(
        `SELECT o.order_id, o.order_date, c.customer_name,
                COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS total
         FROM orders o
         LEFT JOIN customers c
           ON c.org_id = o.org_id AND c.customer_id = o.customer_id
         LEFT JOIN order_items oi
           ON oi.org_id = o.org_id AND oi.order_id = o.order_id
         WHERE o.org_id = $1
         GROUP BY o.org_id, o.order_id, o.order_date, c.customer_name
         ORDER BY o.order_date DESC, o.order_id
         LIMIT $2 OFFSET $3`,
        [orgId, limit, offset],
        orgId,
      );
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify({ limit, offset, orders: rows }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      description: "Get total orders, units sold, and revenue for the company.",
      inputSchema: { placeholder: z.string().optional() },
    },
    async () => {
      const orgId = await getOrgId();
      const rows = await query(
        `SELECT COUNT(DISTINCT order_id) AS orders,
                COALESCE(SUM(quantity), 0) AS units_sold,
                COALESCE(SUM(quantity * unit_price), 0) AS revenue
         FROM order_items
         WHERE org_id = $1`,
        [orgId],
        orgId,
      );
      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(rows[0] ?? {}, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "create_order",
    {
      description: "Create an order and its item atomically for the signed-in company.",
      inputSchema: {
        customer_id: z.string().min(1),
        product_id: z.string().min(1),
        quantity: z.number().int().min(1),
      },
    },
    async ({ customer_id, product_id, quantity }) => {
      const orgId = await getOrgId();
      const orderId = crypto.randomUUID();
      const rows = await withOrg(orgId, async (db) => {
        const customer = await db.query(
          "SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2",
          [orgId, customer_id],
        );
        if (customer.rowCount === 0) {
          throw new Error("Customer not found in this company.");
        }

        const product = await db.query(
          "SELECT current_price FROM products WHERE org_id = $1 AND product_id = $2",
          [orgId, product_id],
        );
        if (product.rowCount === 0) {
          throw new Error("Product not found in this company.");
        }

        const price = product.rows[0].current_price;
        await db.query(
          "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, CURRENT_DATE)",
          [orgId, orderId, customer_id],
        );
        await db.query(
          `INSERT INTO order_items
           (org_id, order_item_id, order_id, product_id, unit_price, quantity)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [orgId, crypto.randomUUID(), orderId, product_id, price, quantity],
        );
        return { order_id: orderId, customer_id, product_id, quantity, unit_price: price };
      });

      return {
        content: [{
          type: "text" as const,
          text: JSON.stringify(rows, null, 2),
        }],
      };
    },
  );
}
