import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { registerSalesTools } from "../../src/sales";
import { registerTaskExtensionAndTools } from "../../src/tasks";
import { createDestructiveStateCodec, TOOL_SCOPE_MAP } from "../../src/security";
import type { UserStateNamespaceLike } from "../../src/rateLimit";
import type { TenantContext } from "../../src/tenant";
import { UserStateCore } from "../../src/userState";

vi.mock("cloudflare:workers", () => ({
  env: {},
  DurableObject: class {},
  WorkflowEntrypoint: class {},
}));

interface DashboardStore {
  orders: Array<{ org_id: string; order_id: string; customer_id: string; order_date: string }>;
  orderItems: Array<{ org_id: string; order_id: string; product_id: string; quantity: number; unit_price: number }>;
  customers: Array<{ org_id: string; customer_id: string; customer_name: string }>;
  products: Array<{ org_id: string; product_id: string; product_name: string; current_price: number }>;
  settings: Array<{ org_id: string; currency: string; sales_threshold: number }>;
  imports: Array<{ org_id: string; import_id: string; status: string }>;
}

let store: DashboardStore;

vi.mock("../../src/tenantRouter", () => {
  const exec = async (orgId: string, sql: string, params: unknown[] = []) => {
    if (sql.includes("COUNT(DISTINCT o.order_id) AS orders")) {
      const targetOrg = String(params[0]);
      const start = params[1] ? String(params[1]) : undefined;
      const end = params[2] ? String(params[2]) : undefined;
      const matchedOrders = store.orders.filter(
        (o) =>
          o.org_id === targetOrg &&
          (!start || o.order_date >= start) &&
          (!end || o.order_date <= end),
      );
      let units = 0;
      let rev = 0;
      for (const o of matchedOrders) {
        for (const oi of store.orderItems.filter((i) => i.org_id === targetOrg && i.order_id === o.order_id)) {
          units += oi.quantity;
          rev += oi.quantity * oi.unit_price;
        }
      }
      return { rows: [{ orders: matchedOrders.length, units_sold: units, revenue: rev }], rowCount: 1 };
    }

    if (sql.includes("SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0) AS revenue") && !sql.includes("COUNT(DISTINCT")) {
      const [targetOrg, start, end] = params as [string, string, string];
      let rev = 0;
      for (const o of store.orders.filter((x) => x.org_id === targetOrg && x.order_date >= start && x.order_date <= end)) {
        for (const oi of store.orderItems.filter((i) => i.org_id === targetOrg && i.order_id === o.order_id)) {
          rev += oi.quantity * oi.unit_price;
        }
      }
      return { rows: [{ revenue: rev }], rowCount: 1 };
    }

    if (sql.includes("SELECT p.product_name AS name")) {
      const targetOrg = String(params[0]);
      const start = params[1] ? String(params[1]) : undefined;
      const end = params[2] ? String(params[2]) : undefined;
      const byProd = new Map<string, { name: string; revenue: number }>();
      for (const o of store.orders.filter((x) => x.org_id === targetOrg && (!start || x.order_date >= start) && (!end || x.order_date <= end))) {
        for (const oi of store.orderItems.filter((i) => i.org_id === targetOrg && i.order_id === o.order_id)) {
          const p = store.products.find((pr) => pr.org_id === targetOrg && pr.product_id === oi.product_id);
          if (!p) continue;
          const prev = byProd.get(p.product_id) ?? { name: p.product_name, revenue: 0 };
          prev.revenue += oi.quantity * oi.unit_price;
          byProd.set(p.product_id, prev);
        }
      }
      const top = [...byProd.values()].sort((a, b) => b.revenue - a.revenue)[0];
      return { rows: top ? [top] : [], rowCount: top ? 1 : 0 };
    }

    if (sql.includes("SELECT c.customer_name AS name")) {
      const targetOrg = String(params[0]);
      const start = params[1] ? String(params[1]) : undefined;
      const end = params[2] ? String(params[2]) : undefined;
      const byCust = new Map<string, { name: string; revenue: number }>();
      for (const o of store.orders.filter((x) => x.org_id === targetOrg && (!start || x.order_date >= start) && (!end || x.order_date <= end))) {
        const c = store.customers.find((cu) => cu.org_id === targetOrg && cu.customer_id === o.customer_id);
        if (!c) continue;
        const prev = byCust.get(c.customer_id) ?? { name: c.customer_name, revenue: 0 };
        for (const oi of store.orderItems.filter((i) => i.org_id === targetOrg && i.order_id === o.order_id)) {
          prev.revenue += oi.quantity * oi.unit_price;
        }
        byCust.set(c.customer_id, prev);
      }
      const top = [...byCust.values()].sort((a, b) => b.revenue - a.revenue)[0];
      return { rows: top ? [top] : [], rowCount: top ? 1 : 0 };
    }

    if (sql.includes("FROM company_settings")) {
      const targetOrg = String(params[0]);
      const s = store.settings.find((x) => x.org_id === targetOrg);
      return { rows: s ? [s] : [], rowCount: s ? 1 : 0 };
    }

    if (sql.includes("FROM imports")) {
      const targetOrg = String(params[0]);
      const list = store.imports.filter((x) => x.org_id === targetOrg);
      return {
        rows: [{
          pending_cnt: list.filter((i) => i.status === "queued" || i.status === "processing").length,
          completed_cnt: list.filter((i) => i.status === "completed").length,
          failed_cnt: list.filter((i) => i.status === "failed" || i.status === "refused").length,
        }],
        rowCount: 1,
      };
    }

    return { rows: [], rowCount: 0 };
  };

  return {
    withTenantDb: async <T>(
      ctx: TenantContext,
      fn: (db: { query: (s: string, p?: unknown[]) => Promise<unknown> }) => Promise<T>,
    ) => fn({ query: (s, p) => exec(ctx.orgId, s, p) }),
    queryTenant: async (ctx: TenantContext, sql: string, params?: unknown[]) => (await exec(ctx.orgId, sql, params)).rows,
  };
});

function createMockUserStateNs(): UserStateNamespaceLike {
  const objects = new Map<string, UserStateCore>();
  return {
    idFromName(name: string) {
      return name as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const key = String(id);
      let core = objects.get(key);
      if (!core) {
        const kv = new Map<string, unknown>();
        core = new UserStateCore({
          transaction: async (fn) =>
            fn({
              get: async <T>(k: string) => kv.get(k) as T | undefined,
              put: async <T>(k: string, v: T) => {
                kv.set(k, v);
              },
              delete: async (k: string) => kv.delete(k),
            }),
          setAlarm: async () => {},
          deleteAlarm: async () => {},
        });
        objects.set(key, core);
      }
      return core;
    },
  };
}

describe("Step 19 Intent-Driven Dashboard KPIs & 5-Widget Composable Library", () => {
  beforeEach(() => {
    const today = new Date().toISOString().slice(0, 10);
    const prior = new Date(Date.now() - 100 * 86_400_000).toISOString().slice(0, 10);

    store = {
      orders: [
        { org_id: "org-alpha", order_id: "ord-a1", customer_id: "1", order_date: today },
        { org_id: "org-alpha", order_id: "ord-a2", customer_id: "1", order_date: today },
        { org_id: "org-alpha", order_id: "ord-a0", customer_id: "1", order_date: prior },
        { org_id: "org-beta", order_id: "ord-b1", customer_id: "10", order_date: today },
      ],
      orderItems: [
        { org_id: "org-alpha", order_id: "ord-a1", product_id: "1", quantity: 3, unit_price: 300 },
        { org_id: "org-alpha", order_id: "ord-a2", product_id: "1", quantity: 2, unit_price: 300 },
        { org_id: "org-alpha", order_id: "ord-a0", product_id: "1", quantity: 4, unit_price: 250 },
        { org_id: "org-beta", order_id: "ord-b1", product_id: "10", quantity: 1, unit_price: 50 },
      ],
      customers: [
        { org_id: "org-alpha", customer_id: "1", customer_name: "Ayesha\u0007 Retailers\nVIP" },
        { org_id: "org-beta", customer_id: "10", customer_name: "Beta Corp" },
      ],
      products: [
        { org_id: "org-alpha", product_id: "1", product_name: "Barcode Scanner Pro", current_price: 300 },
        { org_id: "org-beta", product_id: "10", product_name: "Enterprise Pallet Tag", current_price: 50 },
      ],
      settings: [
        { org_id: "org-alpha", currency: "PKR", sales_threshold: 5000 },
        { org_id: "org-beta", currency: "USD", sales_threshold: 10000 },
      ],
      imports: [
        { org_id: "org-alpha", import_id: "imp-a1", status: "processing" },
        { org_id: "org-alpha", import_id: "imp-a2", status: "completed" },
        { org_id: "org-beta", import_id: "imp-b1", status: "failed" },
      ],
    };
  });

  it("exposes all 5 composable widgets, aggregates KPIs + forecast + DO draft on the server, and enforces tenant isolation", async () => {
    const userState = createMockUserStateNs();
    const codec = createDestructiveStateCodec({ secret: "step19-test-hmac-secret-32chars" });

    // Seed an active UserState draft order ONLY for Alpha user
    const alphaCtx: TenantContext = {
      orgId: "org-alpha",
      userId: "user-alice",
      role: "owner",
      tier: "shared",
      binding: "HYPERDRIVE",
    };
    const alphaStub = userState.get(userState.idFromName("org:org-alpha:user:user-alice"));
    await alphaStub.addToDraft({
      customerId: "1",
      productId: "1",
      productName: "Barcode Scanner Pro",
      unitPrice: "150",
      quantity: 3,
    });

    const makeRpc = (ctx: TenantContext) => {
      const handler = createMcpHandler(
        () => {
          const server = new McpServer({ name: "stockroom-assistant", version: "1.0.0" });
          registerSalesTools(server, async () => ctx, { confirmationCodec: codec, userState });
          registerTaskExtensionAndTools(server, async () => ctx, { confirmationCodec: codec });
          return server;
        },
        { legacy: "stateless" },
      );

      return async (method: string, params: Record<string, unknown> = {}) => {
        const res = await handler.fetch(
          new Request("https://learn-mcp-step-20.syedarohaba.workers.dev/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          }),
        );
        const text = await res.text();
        const line = text.split(/\r?\n/).filter((l) => l.startsWith("data: ")).pop();
        return JSON.parse(line ? line.slice(6) : text);
      };
    };

    const alphaRpc = makeRpc(alphaCtx);
    const betaRpc = makeRpc({
      orgId: "org-beta",
      userId: "user-bob",
      role: "owner",
      tier: "enterprise",
      binding: "HYPERDRIVE_ENTERPRISE",
    });

    // 1. All 5 composable widget URIs are registered & KpiCard renders safely via React (zero unsafe patterns)
    const resources = await alphaRpc("resources/list");
    const uris = (resources.result.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(uris).toContain("ui://stockroom/kpi-card.html");
    expect(uris).toContain("ui://stockroom/orders-table.html");
    expect(uris).toContain("ui://stockroom/sales-chart.html");
    expect(uris).toContain("ui://stockroom/order-form.html");
    expect(uris).toContain("ui://stockroom/task-status.html");

    const kpiHtml = await alphaRpc("resources/read", { uri: "ui://stockroom/kpi-card.html" });
    const widgetText = String(kpiHtml.result.contents[0].text);
    expect(widgetText).not.toContain("window.openai");
    expect(widgetText).toContain("Executive Sales KPIs");

    // 2. get_sales_kpis security metadata, scope, and Rule 4 schema check
    expect(TOOL_SCOPE_MAP.get_sales_kpis).toEqual(["mcp:read"]);
    const toolsList = await alphaRpc("tools/list");
    const kpiTool = (toolsList.result.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>)
      .find((t) => t.name === "get_sales_kpis");
    expect(kpiTool).toBeDefined();
    expect(Object.keys(kpiTool?.inputSchema?.properties ?? {})).not.toContain("orgId");
    expect(Object.keys(kpiTool?.inputSchema?.properties ?? {})).not.toContain("org_id");

    // 3. Alpha receives server-aggregated KPIs + forecast + sanitized customer name + DO draft + pending import
    const alphaRes = await alphaRpc("tools/call", {
      name: "get_sales_kpis",
      arguments: { horizon: "quarter", includeOperations: true },
    });
    const alphaKpi = alphaRes.result.structuredContent;
    expect(alphaKpi.orgId).toBe("org-alpha");
    expect(alphaKpi.currency).toBe("PKR");
    expect(alphaKpi.kpis.orders).toBe(2);
    expect(alphaKpi.kpis.unitsSold).toBe(5);
    expect(alphaKpi.kpis.revenue).toBe(1500);
    expect(alphaKpi.kpis.previousRevenue).toBe(1000);
    expect(alphaKpi.kpis.revenueDeltaPct).toBe(50);
    expect(alphaKpi.kpis.nextQuarterForecast).toBe(1500);
    expect(alphaKpi.leaders.topCustomer.name).toBe("Ayesha Retailers VIP");
    expect(alphaKpi.operations.activeDraft).toMatchObject({
      hasDraft: true,
      itemCount: 3,
      estimatedTotal: 450,
    });
    expect(alphaKpi.operations.imports).toEqual({
      pendingOrProcessing: 1,
      completed: 1,
      failed: 0,
    });

    // 4. Beta is isolated: sees only USD, its 1 order ($50), failed import (1), and zero Alpha draft
    const betaRes = await betaRpc("tools/call", {
      name: "get_sales_kpis",
      arguments: { horizon: "quarter", includeOperations: true },
    });
    const betaKpi = betaRes.result.structuredContent;
    expect(betaKpi.orgId).toBe("org-beta");
    expect(betaKpi.currency).toBe("USD");
    expect(betaKpi.kpis.orders).toBe(1);
    expect(betaKpi.kpis.revenue).toBe(50);
    expect(betaKpi.operations.activeDraft.hasDraft).toBe(false);
    expect(betaKpi.operations.imports).toEqual({
      pendingOrProcessing: 0,
      completed: 0,
      failed: 1,
    });
  });
});
