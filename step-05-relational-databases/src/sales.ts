import * as z from "zod/v4";
import { McpServer } from "@modelcontextprotocol/server";
import { Client } from "pg";
import { env } from "cloudflare:workers";

async function query<T>(
  sql: string,
  values: unknown[] = [],
): Promise<T[]> {
  const db = new Client({
    connectionString: env.HYPERDRIVE.connectionString,
  });

  db.on("error", (error) => {
    console.error("Database connection error:", error);
  });

  try {
    await db.connect();
    const result = await db.query(sql, values);
    return result.rows as T[];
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
    async (_args, _ctx) => {
      const orgId = await getOrgId();

      const rows = await query(
        `SELECT table_name, column_name, data_type
         FROM information_schema.columns
         WHERE table_schema = 'public'
         ORDER BY table_name, ordinal_position`,
      );

      return {
        content: [{
          type: "text",
          text: JSON.stringify({ orgId, schema: rows }, null, 2),
        }],
      };
    },
  );

  server.registerTool(
    "answer_business_question",
    {
      description: "Answer basic sales questions for the signed-in company.",
      inputSchema: {
        question: z.string().min(1),
      },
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
      );

      return {
        content: [{
          type: "text",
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
        type: "text",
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
