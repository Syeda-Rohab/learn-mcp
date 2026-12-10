import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";

interface MockMember {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  createdAt: string;
}

interface MockOrg {
  id: string;
  name: string;
  slug: string;
}

const mockOrgs: MockOrg[] = [
  { id: "org-shared-a", name: "Alpha Distributors", slug: "alpha-dist" },
  { id: "org-ent-b", name: "Beta Enterprise Retail", slug: "beta-ent" },
];

let mockMembers: MockMember[] = [];
const mockKv = new Map<string, string>();
const routedConnections: string[] = [];

const SHARED_CONN = "postgresql://app_runtime:mock@shared-neon:5432/neondb";
const ENT_CONN = "postgresql://app_runtime:mock@enterprise-neon:5432/neondb_enterprise";

interface MockPgStore {
  customers: Array<{ org_id: string; customer_id: string; customer_name: string }>;
  products: Array<{
    org_id: string;
    product_id: string;
    sku: string | null;
    product_name: string;
    current_price: string;
  }>;
  orders: Array<{ org_id: string; order_id: string; customer_id: string; order_date: string }>;
  orderItems: Array<{ org_id: string; order_id: string; product_id: string; unit_price: string; quantity: number }>;
  settings: Map<string, { org_id: string; currency: string; fiscal_year_start: number; sales_threshold: number }>;
}

let sharedStore: MockPgStore;
let enterpriseStore: MockPgStore;

function resetStores() {
  mockMembers = [
    { id: "m-1", organizationId: "org-shared-a", userId: "user-alice", role: "owner", createdAt: "2026-12-01" },
    { id: "m-2", organizationId: "org-shared-a", userId: "user-maya", role: "member", createdAt: "2026-12-02" },
    { id: "m-3", organizationId: "org-ent-b", userId: "user-bob", role: "owner", createdAt: "2026-12-01" },
  ];
  mockKv.clear();
  routedConnections.length = 0;

  sharedStore = {
    customers: [
      { org_id: "org-shared-a", customer_id: "1", customer_name: "Alpha Customer" },
      { org_id: "org-shared-c", customer_id: "99", customer_name: "Charlie Neighbor" },
    ],
    products: [
      { org_id: "org-shared-a", product_id: "16", sku: "SKU-4471-B", product_name: "Insulated Vaccine Cooler Box", current_price: "14500.00" },
      { org_id: "org-shared-c", product_id: "901", sku: "SKU-9999-Z", product_name: "Charlie Secret Item", current_price: "99000.00" },
    ],
    orders: [
      { org_id: "org-shared-a", order_id: "ORD-ALPHA-1", customer_id: "1", order_date: "2026-12-05" },
      { org_id: "org-shared-c", order_id: "ORD-CHARLIE-9", customer_id: "99", order_date: "2026-12-06" },
    ],
    orderItems: [
      { org_id: "org-shared-a", order_id: "ORD-ALPHA-1", product_id: "16", unit_price: "14500.00", quantity: 2 },
      { org_id: "org-shared-c", order_id: "ORD-CHARLIE-9", product_id: "901", unit_price: "99000.00", quantity: 1 },
    ],
    settings: new Map([
      ["org-shared-a", { org_id: "org-shared-a", currency: "PKR", fiscal_year_start: 1, sales_threshold: 10000 }],
    ]),
  };

  enterpriseStore = {
    customers: [{ org_id: "org-ent-b", customer_id: "501", customer_name: "Beta Enterprise HQ" }],
    products: [
      { org_id: "org-ent-b", product_id: "601", sku: "SKU-8830-C", product_name: "Cold-Chain Probe Logger", current_price: "420.00" },
    ],
    orders: [{ org_id: "org-ent-b", order_id: "ORD-BETA-1", customer_id: "501", order_date: "2026-12-08" }],
    orderItems: [{ org_id: "org-ent-b", order_id: "ORD-BETA-1", product_id: "601", unit_price: "420.00", quantity: 3 }],
    settings: new Map([
      ["org-ent-b", { org_id: "org-ent-b", currency: "USD", fiscal_year_start: 1, sales_threshold: 50000 }],
    ]),
  };
}

function createMockD1(): D1Database {
  return {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          args = values;
          return stmt;
        },
        async first<T>() {
          const allRes = await stmt.all<T>();
          return (allRes.results?.[0] ?? null) as T | null;
        },
        async all<T>() {
          if (sql.includes("FROM organization o") && sql.includes("WHERE m.userId = ? AND o.id = ?")) {
            const [userId, orgId] = args as [string, string];
            const m = mockMembers.find((x) => x.userId === userId && x.organizationId === orgId);
            const o = mockOrgs.find((x) => x.id === orgId);
            return { results: (m && o ? [{ orgId: o.id, role: m.role }] : []) as T[] };
          }
          if (sql.includes("FROM organization o") && sql.includes("WHERE m.userId = ?")) {
            const [userId] = args as [string];
            const rows = mockMembers
              .filter((m) => m.userId === userId)
              .map((m) => {
                const o = mockOrgs.find((x) => x.id === m.organizationId)!;
                return { orgId: o.id, name: o.name, slug: o.slug, role: m.role };
              });
            return { results: rows as T[] };
          }
          return { results: [] as T[] };
        },
        async run() {
          return { success: true };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

function createMockKv(): KVNamespace {
  return {
    async get(key: string, type?: string) {
      const raw = mockKv.get(key) ?? null;
      if (raw === null) return null;
      return type === "json" ? JSON.parse(raw) : raw;
    },
    async put(key: string, value: string) {
      mockKv.set(key, value);
    },
    async delete(key: string) {
      mockKv.delete(key);
    },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      const keys = [...mockKv.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace;
}

vi.mock("cloudflare:workers", () => ({
  env: {
    HYPERDRIVE: { connectionString: SHARED_CONN },
    HYPERDRIVE_ENTERPRISE: { connectionString: ENT_CONN },
    NOTES: createMockKv(),
    USE_TEST_EMBEDDER: "1",
  },
}));

vi.mock("pg", () => {
  class MockClient {
    private readonly store: MockPgStore;
    private activeOrgId: string | null = null;
    private inTx = false;

    constructor(opts: { connectionString: string }) {
      routedConnections.push(opts.connectionString);
      this.store = opts.connectionString === ENT_CONN ? enterpriseStore : sharedStore;
    }

    async connect() {}
    async end() {}

    async query(sql: string, values: unknown[] = []) {
      if (sql === "BEGIN") {
        this.inTx = true;
        return { rows: [], rowCount: 0 };
      }
      if (sql === "COMMIT" || sql === "ROLLBACK") {
        this.inTx = false;
        this.activeOrgId = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("set_config('app.current_org_id'")) {
        this.activeOrgId = String(values[0] ?? "");
        return { rows: [], rowCount: 1 };
      }

      const rlsOrg = this.inTx ? this.activeOrgId : null;
      if (!rlsOrg) {
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes("FROM orders o") && !sql.includes("COUNT(DISTINCT o.order_id)")) {
        const rows = this.store.orders
          .filter((o) => o.org_id === rlsOrg)
          .map((o) => {
            const c = this.store.customers.find((x) => x.org_id === rlsOrg && x.customer_id === o.customer_id);
            const total = this.store.orderItems
              .filter((oi) => oi.org_id === rlsOrg && oi.order_id === o.order_id)
              .reduce((sum, oi) => sum + Number(oi.unit_price) * oi.quantity, 0);
            return {
              order_id: o.order_id,
              order_date: o.order_date,
              customer_name: c?.customer_name ?? null,
              total: String(total),
            };
          });
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("TO_CHAR(o.order_date")) {
        const months = new Map<string, { month: string; orders: number; units_sold: number; revenue: number }>();
        for (const o of this.store.orders.filter((x) => x.org_id === rlsOrg)) {
          const m = o.order_date.slice(0, 7);
          const entry = months.get(m) ?? { month: m, orders: 0, units_sold: 0, revenue: 0 };
          entry.orders += 1;
          for (const oi of this.store.orderItems.filter((x) => x.org_id === rlsOrg && x.order_id === o.order_id)) {
            entry.units_sold += oi.quantity;
            entry.revenue += oi.quantity * Number(oi.unit_price);
          }
          months.set(m, entry);
        }
        return { rows: [...months.values()], rowCount: months.size };
      }

      if (sql.includes("COUNT(DISTINCT o.order_id) AS orders")) {
        const orders = this.store.orders.filter((o) => o.org_id === rlsOrg);
        const items = this.store.orderItems.filter((oi) => oi.org_id === rlsOrg);
        return {
          rows: [{
            orders: String(orders.length),
            units_sold: String(items.reduce((s, i) => s + i.quantity, 0)),
            revenue: String(items.reduce((s, i) => s + Number(i.unit_price) * i.quantity, 0)),
          }],
          rowCount: 1,
        };
      }

      if (sql.includes("FROM customers") && sql.includes("ORDER BY customer_name")) {
        const rows = this.store.customers.filter((c) => c.org_id === rlsOrg);
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("FROM products") && sql.includes("ORDER BY product_name")) {
        const rows = this.store.products.filter((p) => p.org_id === rlsOrg);
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("FROM company_settings WHERE org_id = $1")) {
        const row = this.store.settings.get(rlsOrg);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.includes("FROM customers WHERE org_id = $1 AND customer_id = $2")) {
        const rows = this.store.customers.filter(
          (c) => c.org_id === rlsOrg && c.org_id === String(values[0]) && c.customer_id === String(values[1]),
        );
        return { rows, rowCount: rows.length };
      }

      if (sql.includes("FROM products WHERE org_id = $1 AND product_id = $2")) {
        const rows = this.store.products.filter(
          (p) => p.org_id === rlsOrg && p.org_id === String(values[0]) && p.product_id === String(values[1]),
        );
        return { rows, rowCount: rows.length };
      }

      if (sql.startsWith("INSERT INTO orders")) {
        const [orgId, orderId, customerId] = values as [string, string, string];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        this.store.orders.push({ org_id: orgId, order_id: orderId, customer_id: customerId, order_date: "2026-12-10" });
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith("INSERT INTO order_items")) {
        const [orgId, orderId, productId, price, qty] = values as [string, string, string, string, number];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        this.store.orderItems.push({ org_id: orgId, order_id: orderId, product_id: productId, unit_price: price, quantity: qty });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockClient };
});

type RegisteredTool = {
  config: {
    description?: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    inputSchema?: { shape?: Record<string, unknown> };
    _meta?: { ui?: { resourceUri?: string }; [key: string]: unknown };
  };
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content: Array<{ type: string; text: string }>;
  }>;
};

type RegisteredAppRes = {
  name: string;
  uri: string;
  config: { mimeType?: string; _meta?: { ui?: { csp?: Record<string, unknown> } } };
  readCallback: (uri: URL) => Promise<{
    contents: Array<{ uri: string; mimeType?: string; text: string; _meta?: Record<string, unknown> }>;
  }>;
};

async function buildServerFor(userId: string, tokenOrgId?: string) {
  const { resolveTenantContext } = await import("../../src/tenant.js");
  const { registerSalesTools } = await import("../../src/sales.js");

  const authDb = createMockD1();
  const tools = new Map<string, RegisteredTool>();
  const resources = new Map<string, RegisteredAppRes>();

  const fakeServer = {
    registerTool(name: string, config: RegisteredTool["config"], handler: RegisteredTool["handler"]) {
      tools.set(name, { config, handler });
    },
    registerResource(name: string, uriOrTemplate: unknown, config: RegisteredAppRes["config"], readCallback: RegisteredAppRes["readCallback"]) {
      const uri = typeof uriOrTemplate === "string" ? uriOrTemplate : "template";
      resources.set(uri, { name, uri, config, readCallback });
    },
  } as unknown as McpServer;

  const resolveCtx = () =>
    resolveTenantContext({
      userId,
      tokenOrgId,
      authDb,
      resolveTier: async (orgId) =>
        orgId === "org-ent-b"
          ? { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" }
          : { tier: "shared", dbBinding: "HYPERDRIVE" },
    });

  registerSalesTools(fakeServer, resolveCtx);
  return { tools, resources, resolveCtx };
}

describe("Step 09 Generative UI MCP Apps (resources, linkage, fallbacks & tenant isolation)", () => {
  beforeEach(resetStores);

  it("registers three self-contained ui:// React widget resources with RESOURCE_MIME_TYPE and empty CSP", async () => {
    const { ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI } = await import("../../src/sales.js");
    const alpha = await buildServerFor("user-alice", "org-shared-a");

    for (const uri of [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI]) {
      const res = alpha.resources.get(uri);
      expect(res, `Missing UI resource ${uri}`).toBeDefined();
      expect(res!.config.mimeType).toBe(RESOURCE_MIME_TYPE);

      const read = await res!.readCallback(new URL(uri));
      expect(read.contents[0].mimeType).toBe("text/html;profile=mcp-app");
      expect(read.contents[0].text).toContain("<!doctype html>");
      expect(read.contents[0].text).not.toContain("esm.sh");
      expect(read.contents[0]._meta?.ui).toBeDefined();
    }
  });

  it("links list_orders, get_sales_summary, and open_order_form to the right ui:// URIs with text fallbacks", async () => {
    const { ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI } = await import("../../src/sales.js");
    const alpha = await buildServerFor("user-alice", "org-shared-a");

    expect(alpha.tools.get("list_orders")!.config._meta?.ui?.resourceUri).toBe(ORDERS_TABLE_URI);
    expect(alpha.tools.get("list_orders")!.config._meta?.["ui/resourceUri"]).toBe(ORDERS_TABLE_URI);
    expect(alpha.tools.get("get_sales_summary")!.config._meta?.ui?.resourceUri).toBe(SALES_CHART_URI);
    expect(alpha.tools.get("open_order_form")!.config._meta?.ui?.resourceUri).toBe(ORDER_FORM_URI);

    const ordersRes = await alpha.tools.get("list_orders")!.handler({ limit: 20 });
    expect(ordersRes.structuredContent).toBeDefined();
    expect(ordersRes.content[0].text).toContain("ORD-ALPHA-1");

    const chartRes = await alpha.tools.get("get_sales_summary")!.handler({ groupBy: "month", limit: 20 });
    expect(chartRes.structuredContent).toBeDefined();
    expect(chartRes.content[0].text).toContain("2026-12");

    const formRes = await alpha.tools.get("open_order_form")!.handler({});
    expect(formRes.structuredContent).toBeDefined();
    expect(formRes.content[0].text).toContain("Alpha Customer");
    expect(formRes.content[0].text).toContain("SKU-4471-B");
  });

  it("enforces strict tenant isolation across widgets and widget-triggered create_order callbacks", async () => {
    const alpha = await buildServerFor("user-alice", "org-shared-a");
    const beta = await buildServerFor("user-bob", "org-ent-b");

    // Alpha OrdersTable and OrderForm never see Charlie neighbor (shared DB) or Beta (enterprise DB):
    const alphaOrders = await alpha.tools.get("list_orders")!.handler({ limit: 20 });
    expect(alphaOrders.content[0].text).toContain("ORD-ALPHA-1");
    expect(alphaOrders.content[0].text).not.toContain("ORD-CHARLIE-9");
    expect(alphaOrders.content[0].text).not.toContain("ORD-BETA-1");

    const alphaForm = await alpha.tools.get("open_order_form")!.handler({});
    expect(alphaForm.content[0].text).toContain("Alpha Customer");
    expect(alphaForm.content[0].text).not.toContain("Charlie Neighbor");
    expect(alphaForm.content[0].text).not.toContain("Beta Enterprise HQ");

    // Beta SalesChart sees ONLY Beta Enterprise data via HYPERDRIVE_ENTERPRISE:
    const betaSummary = await beta.tools.get("get_sales_summary")!.handler({ groupBy: "month", limit: 20 });
    expect(betaSummary.content[0].text).toContain("1260");
    expect(routedConnections).toContain(SHARED_CONN);
    expect(routedConnections).toContain(ENT_CONN);

    // Cross-company create_order callback from widget must fail:
    const crossCreate = await alpha.tools.get("create_order")!.handler({
      customer_id: "501",
      product_id: "601",
      quantity: 1,
    });
    expect(crossCreate.isError).toBe(true);
    expect(crossCreate.content[0].text).toBe("Customer not found.");

    // Valid same-company create_order succeeds:
    const okCreate = await alpha.tools.get("create_order")!.handler({
      customer_id: "1",
      product_id: "16",
      quantity: 2,
    });
    expect(okCreate.isError).toBeUndefined();
    expect((okCreate.structuredContent as { order_id?: string }).order_id).toBeDefined();
  });

  it("exposes no org_id/user_id parameters and avoids client-specific APIs or unsafe innerHTML", async () => {
    const alpha = await buildServerFor("user-alice", "org-shared-a");
    for (const [name, tool] of alpha.tools.entries()) {
      const keys = Object.keys(tool.config.inputSchema?.shape ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(keys, `Tool ${name} must not accept ${forbidden}`).not.toContain(forbidden);
      }
    }

    const widgetFiles = [
      "widgets/shared/useMcpWidget.ts",
      "widgets/orders-table/main.tsx",
      "widgets/sales-chart/main.tsx",
      "widgets/order-form/main.tsx",
    ];
    for (const rel of widgetFiles) {
      const src = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      expect(src).not.toContain("window.openai");
      expect(src).not.toContain("innerHTML");
      expect(src).not.toContain("dangerouslySetInnerHTML");
    }
  });
});
