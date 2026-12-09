import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";

type QueryRecord = { sql: string; values: unknown[] };
const queryLog: QueryRecord[] = [];
let activeTenantSetting: string | null = null;
let inTransaction = false;
let shouldThrowDuringWork = false;

interface MockOrderRow {
  org_id: string;
  order_id: string;
  customer_id: string;
  customer_name: string;
  order_date: string;
  product_id: string;
  product_name: string;
  unit_price: string;
  quantity: number;
}

const seedOrders: MockOrderRow[] = [
  {
    org_id: "org-alpha",
    order_id: "ORD-A2",
    customer_id: "1",
    customer_name: "Ayesha Khan",
    order_date: "2026-04-10",
    product_id: "10",
    product_name: "Notebook",
    unit_price: "250.00",
    quantity: 2,
  },
  {
    org_id: "org-alpha",
    order_id: "ORD-A1",
    customer_id: "1",
    customer_name: "Ayesha Khan",
    order_date: "2026-03-05",
    product_id: "11",
    product_name: "Desk Lamp",
    unit_price: "1800.00",
    quantity: 1,
  },
  {
    org_id: "org-beta",
    order_id: "ORD-B1",
    customer_id: "2",
    customer_name: "Bilal Ahmed",
    order_date: "2026-04-12",
    product_id: "20",
    product_name: "Office Chair",
    unit_price: "8500.00",
    quantity: 1,
  },
];

const mockCustomers = [
  { org_id: "org-alpha", customer_id: "1", customer_name: "Ayesha Khan" },
  { org_id: "org-beta", customer_id: "2", customer_name: "Bilal Ahmed" },
];

const mockProducts = [
  { org_id: "org-alpha", product_id: "10", product_name: "Notebook", current_price: "250.00" },
  { org_id: "org-alpha", product_id: "11", product_name: "Desk Lamp", current_price: "1800.00" },
  { org_id: "org-beta", product_id: "20", product_name: "Office Chair", current_price: "8500.00" },
];

vi.mock("cloudflare:workers", () => ({
  env: {
    HYPERDRIVE: {
      connectionString: "postgresql://app_runtime:mock@localhost:5432/neondb",
    },
  },
}));

vi.mock("pg", () => {
  class MockClient {
    async connect() {}
    async end() {}
    async query(sql: string, values: unknown[] = []) {
      queryLog.push({ sql, values });

      if (sql === "BEGIN") {
        inTransaction = true;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "COMMIT") {
        inTransaction = false;
        activeTenantSetting = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "ROLLBACK") {
        inTransaction = false;
        activeTenantSetting = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("set_config('app.current_org_id'")) {
        activeTenantSetting = String(values[0] ?? "");
        return { rows: [{ set_config: activeTenantSetting }], rowCount: 1 };
      }

      if (shouldThrowDuringWork) {
        throw new Error("Simulated SQL failure");
      }

      // Enforce RLS fail-closed behavior like Neon: without activeTenantSetting, return 0 rows
      const rlsOrg = inTransaction ? activeTenantSetting : null;
      if (!rlsOrg) {
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes("FROM customers WHERE org_id = $1 AND customer_id = $2")) {
        const rows = mockCustomers.filter(
          (c) => c.org_id === rlsOrg && c.org_id === String(values[0]) && c.customer_id === String(values[1]),
        );
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("FROM products WHERE org_id = $1 AND product_id = $2")) {
        const rows = mockProducts.filter(
          (p) => p.org_id === rlsOrg && p.org_id === String(values[0]) && p.product_id === String(values[1]),
        );
        return { rows, rowCount: rows.length };
      }

      if (sql.startsWith("INSERT INTO orders") || sql.startsWith("INSERT INTO order_items")) {
        if (String(values[0]) !== rlsOrg) {
          throw new Error("new row violates row-level security policy");
        }
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM orders o") && sql.includes("LIMIT")) {
        const scoped = seedOrders.filter((o) => o.org_id === rlsOrg && o.org_id === String(values[0]));
        const limitVal = Number(values[values.length - 1] ?? 20);
        const rows = scoped.slice(0, limitVal).map((o) => ({
          order_id: o.order_id,
          order_date: o.order_date,
          customer_name: o.customer_name,
          total: String(Number(o.unit_price) * o.quantity),
        }));
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("TO_CHAR(o.order_date, 'YYYY-MM')")) {
        const scoped = seedOrders.filter((o) => o.org_id === rlsOrg && o.org_id === String(values[0]));
        return {
          rows: scoped.map((o) => ({
            month: o.order_date.slice(0, 7),
            orders: "1",
            units_sold: String(o.quantity),
            revenue: String(Number(o.unit_price) * o.quantity),
          })),
          rowCount: scoped.length,
        };
      }

      if (sql.includes("COUNT(DISTINCT o.order_id) AS orders")) {
        const scoped = seedOrders.filter((o) => o.org_id === rlsOrg && o.org_id === String(values[0]));
        const totalUnits = scoped.reduce((acc, r) => acc + r.quantity, 0);
        const totalRevenue = scoped.reduce((acc, r) => acc + Number(r.unit_price) * r.quantity, 0);
        return {
          rows: [{
            orders: String(scoped.length),
            units_sold: String(totalUnits),
            revenue: String(totalRevenue),
          }],
          rowCount: 1,
        };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockClient };
});

type RegisteredTool = {
  config: {
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
    };
  };
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content: Array<{ type: string; text: string }>;
  }>;
};

async function createToolsForOrg(orgId: string) {
  const { registerSalesTools } = await import("./sales.js");
  const tools = new Map<string, RegisteredTool>();
  const fakeServer = {
    registerTool(
      name: string,
      config: RegisteredTool["config"],
      handler: RegisteredTool["handler"],
    ) {
      tools.set(name, { config, handler });
    },
  } as unknown as McpServer;

  registerSalesTools(fakeServer, async () => orgId);
  return tools;
}

describe("Step 06 sales tools & tenant isolation", () => {
  beforeEach(() => {
    queryLog.length = 0;
    activeTenantSetting = null;
    inTransaction = false;
    shouldThrowDuringWork = false;
  });

  it("sets app.current_org_id inside a transaction and commits", async () => {
    const tools = await createToolsForOrg("org-alpha");
    const listOrders = tools.get("list_orders")!;
    const res = await listOrders.handler({ limit: 1 });

    expect(res.isError).toBeUndefined();
    const payload = JSON.parse(res.content[0].text);
    expect(payload.orders).toHaveLength(1);
    expect(payload.orders[0].order_id).toBe("ORD-A2");
    expect(payload.hasMore).toBe(true);
    expect(typeof payload.nextCursor).toBe("string");

    expect(queryLog[0].sql).toBe("BEGIN");
    expect(queryLog[1].sql).toContain("set_config('app.current_org_id', $1, true)");
    expect(queryLog[1].values).toEqual(["org-alpha"]);
    expect(queryLog[queryLog.length - 1].sql).toBe("COMMIT");
  });

  it("rolls back the transaction if a query fails", async () => {
    const { withOrg } = await import("./sales.js");
    shouldThrowDuringWork = true;

    await expect(
      withOrg("org-alpha", async (db) => db.query("SELECT 1")),
    ).rejects.toThrow("Simulated SQL failure");

    expect(queryLog.map((q) => q.sql)).toContain("ROLLBACK");
  });

  it("isolates tenant data across org-alpha and org-beta", async () => {
    const alphaTools = await createToolsForOrg("org-alpha");
    const betaTools = await createToolsForOrg("org-beta");

    const alphaSummary = JSON.parse(
      (await alphaTools.get("get_sales_summary")!.handler({ groupBy: "overall", limit: 20 })).content[0].text,
    );
    const betaSummary = JSON.parse(
      (await betaTools.get("get_sales_summary")!.handler({ groupBy: "overall", limit: 20 })).content[0].text,
    );

    expect(alphaSummary.summary.orders).toBe("2");
    expect(betaSummary.summary.orders).toBe("1");

    const alphaMonthly = JSON.parse(
      (await alphaTools.get("get_sales_summary")!.handler({ groupBy: "month", limit: 20 })).content[0].text,
    );
    expect(alphaMonthly.rows).toHaveLength(2);
  });

  it("returns recoverable isError and uniform not-found errors in create_order", async () => {
    const alphaTools = await createToolsForOrg("org-alpha");
    const createOrder = alphaTools.get("create_order")!;

    const badId = await createOrder.handler({
      customer_id: "abc",
      product_id: "10",
      quantity: 1,
    });
    expect(badId.isError).toBe(true);

    // Nonexistent vs cross-tenant customer both return identical message
    const missingCustomer = await createOrder.handler({
      customer_id: "9999",
      product_id: "10",
      quantity: 1,
    });
    const otherOrgCustomer = await createOrder.handler({
      customer_id: "2",
      product_id: "10",
      quantity: 1,
    });
    expect(missingCustomer.isError).toBe(true);
    expect(otherOrgCustomer.isError).toBe(true);
    expect(missingCustomer.content[0].text).toBe(otherOrgCustomer.content[0].text);

    // Cross-tenant product returns uniform error
    const otherOrgProduct = await createOrder.handler({
      customer_id: "1",
      product_id: "20",
      quantity: 1,
    });
    expect(otherOrgProduct.isError).toBe(true);
    expect(otherOrgProduct.content[0].text).toBe("Product not found.");

    // Valid order succeeds and copies unit_price from products.current_price
    const valid = await createOrder.handler({
      customer_id: "1",
      product_id: "10",
      quantity: 3,
    });
    expect(valid.isError).toBeUndefined();
    const created = JSON.parse(valid.content[0].text);
    expect(created.unit_price).toBe("250.00");
    expect(created.quantity).toBe(3);
  });

  it("rejects malformed pagination cursors with recoverable isError", async () => {
    const tools = await createToolsForOrg("org-alpha");
    const res = await tools.get("list_orders")!.handler({
      limit: 10,
      cursor: "not-base64-json",
    });
    expect(res.isError).toBe(true);
  });

  it("sets readOnlyHint annotations on read tools and false on create_order", async () => {
    const tools = await createToolsForOrg("org-alpha");
    for (const name of [
      "describe_schema",
      "answer_business_question",
      "compare_designs",
      "list_orders",
      "get_sales_summary",
    ]) {
      expect(tools.get(name)!.config.annotations?.readOnlyHint).toBe(true);
    }
    expect(tools.get("create_order")!.config.annotations?.readOnlyHint).toBe(false);
  });
});

describe("Step 06 RLS migration and query-level checks", () => {
  const migrationPath = path.join(
    process.cwd(),
    "db",
    "migrations",
    "003_rls_and_role.sql",
  );
  const salesPath = path.join(process.cwd(), "src", "sales.ts");
  const migrationSql = fs.readFileSync(migrationPath, "utf8");
  const salesSource = fs.readFileSync(salesPath, "utf8");

  it("enforces NOBYPASSRLS, NOSUPERUSER, and REVOKE TRUNCATE for app_runtime", () => {
    expect(migrationSql).toContain("NOSUPERUSER");
    expect(migrationSql).toContain("NOBYPASSRLS");
    expect(migrationSql).toContain("REVOKE TRUNCATE");
  });

  it("enables and forces RLS with USING and WITH CHECK on all five tables", () => {
    for (const table of ["categories", "customers", "products", "orders", "order_items"]) {
      expect(migrationSql).toContain(
        `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`,
      );
      expect(migrationSql).toContain(
        `ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`,
      );
      expect(migrationSql).toContain(
        `CREATE POLICY tenant_${table} ON public.${table}`,
      );
    }

    const clauses = migrationSql.match(
      /org_id = current_setting\('app\.current_org_id', true\)/g,
    );
    expect(clauses?.length).toBe(10);
  });

  it("keeps explicit org_id scoping in src/sales.ts business queries", () => {
    expect(salesSource).toContain("o.org_id = $1");
    expect(salesSource).toContain("FROM customers WHERE org_id = $1");
    expect(salesSource).toContain("FROM products WHERE org_id = $1");
    expect(salesSource).toContain("c.org_id = o.org_id");
    expect(salesSource).toContain("oi.org_id = o.org_id");
    expect(salesSource).toContain("p.org_id = oi.org_id");
  });
});
