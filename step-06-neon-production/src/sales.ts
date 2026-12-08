import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "pg";
import { env } from "cloudflare:workers";

async function query<T>(
  sql: string,
  values: unknown[] = [],
  orgId: string,
): Promise<T[]> {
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

    const result = await db.query(sql, values);
    await db.query("COMMIT");
    return result.rows as T[];
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await db.end();
  }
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
          type: 'text' as const,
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
                SUM(quantity) AS units_sold,
                SUM(quantity * unit_price) AS revenue
         FROM order_items
         WHERE org_id = $1`,
        [orgId],
        orgId,
      );

      return {
        content: [{
          type: 'text' as const,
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
        type: 'text' as const,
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
}

