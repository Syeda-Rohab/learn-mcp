import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "../../src/company";
import { registerDraftTools } from "../../src/drafts";
import { registerEventsExtensionAndTools } from "../../src/events";
import { registerNotesAndPrompts } from "../../src/notes";
import { registerSalesTools, type CreateTenantOrderDeps } from "../../src/sales";
import { createDestructiveStateCodec } from "../../src/security";
import { registerSkillsExtension } from "../../src/skills";
import { type TenantContext } from "../../src/tenant";
import { UserStateCore } from "../../src/userState";
import type { UserStateNamespaceLike } from "../../src/rateLimit";

interface NoteOrderStore {
  customers: Array<{ org_id: string; customer_id: string; customer_name: string }>;
  products: Array<{ org_id: string; product_id: string; sku: string; product_name: string; current_price: string }>;
  orders: Array<{ org_id: string; order_id: string; customer_id: string; order_date: string; status: string }>;
  orderItems: Array<{ org_id: string; order_item_id: number; order_id: string; product_id: string; quantity: number; unit_price: string }>;
}

let store: NoteOrderStore;
let seq = 1;

vi.mock("cloudflare:workers", () => ({
  env: {},
  DurableObject: class {},
  WorkflowEntrypoint: class {},
}));

vi.mock("../../src/tenantRouter", () => {
  const exec = async (orgId: string, sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM orders o") && sql.includes("LEFT JOIN order_items oi")) {
      const targetOrg = String(params[0] ?? orgId);
      const rows = store.orders
        .filter((o) => o.org_id === targetOrg)
        .map((o) => {
          const c = store.customers.find((cu) => cu.org_id === targetOrg && cu.customer_id === o.customer_id);
          const total = store.orderItems
            .filter((oi) => oi.org_id === targetOrg && oi.order_id === o.order_id)
            .reduce((sum, oi) => sum + oi.quantity * Number(oi.unit_price), 0);
          return {
            order_id: o.order_id,
            order_date: o.order_date,
            customer_name: c?.customer_name ?? null,
            total: total.toFixed(2),
          };
        });
      return { rows, rowCount: rows.length };
    }
    if (sql.includes("FROM customers") && sql.includes("WHERE org_id = $1 AND customer_id = $2")) {
      const [tOrg, cid] = params as [string, string];
      const c = store.customers.find((x) => x.org_id === tOrg && x.customer_id === String(cid));
      return { rows: c ? [c] : [], rowCount: c ? 1 : 0 };
    }
    if (sql.includes("FROM products")) {
      const tOrg = String(params[0]);
      const pIds = Array.isArray(params[1]) ? params[1].map(Number) : [Number(params[1])];
      const matches = store.products.filter((p) => p.org_id === tOrg && pIds.includes(Number(p.product_id)));
      return { rows: matches, rowCount: matches.length };
    }
    if (sql.includes("INSERT INTO orders")) {
      const [oid, tOrg, cid, dt] = params as [string, string, string, string];
      store.orders.push({ org_id: tOrg, order_id: oid, customer_id: String(cid), order_date: dt, status: "confirmed" });
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("INSERT INTO order_items")) {
      const [tOrg, oid, pid, price, qty] = params as [string, string, string, string, number];
      store.orderItems.push({ org_id: tOrg, order_item_id: seq++, order_id: oid, product_id: String(pid), unit_price: String(price), quantity: qty });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };

  return {
    withTenantDb: async <T>(ctx: TenantContext, fn: (db: { query: (s: string, p?: unknown[]) => Promise<unknown> }) => Promise<T>) =>
      fn({ query: (s, p = []) => exec(ctx.orgId, s, p) }),
    queryTenant: async <T>(ctx: TenantContext, sql: string, params: unknown[] = []): Promise<T[]> =>
      (await exec(ctx.orgId, sql, params)).rows as T[],
    resolveTenantTier: async (orgId: string) =>
      orgId === "org-beta" ? { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" } : { tier: "shared", dbBinding: "HYPERDRIVE" },
  };
});

function mockKv(): KVNamespace {
  const m = new Map<string, string>();
  return {
    async get(k: string, t?: string) {
      const v = m.get(k) ?? null;
      return v !== null && t === "json" ? JSON.parse(v) : v;
    },
    async put(k: string, v: string) { m.set(k, String(v)); },
    async delete(k: string) { m.delete(k); },
    async list({ prefix = "" }: { prefix?: string } = {}) {
      return { keys: Array.from(m.keys()).filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true, cursor: "" };
    },
  } as unknown as KVNamespace;
}

function mockUserState(): UserStateNamespaceLike {
  const objs = new Map<string, UserStateCore>();
  const getCore = (name: string) => {
    let c = objs.get(name);
    if (!c) {
      const kv = new Map<string, unknown>();
      c = new UserStateCore({
        async transaction(fn) {
          return fn({
            get: async <T>(k: string) => kv.get(k) as T | undefined,
            put: async <T>(k: string, v: T) => { kv.set(k, structuredClone(v)); },
            delete: async (k: string) => kv.delete(k),
          });
        },
        setAlarm: async () => {},
        deleteAlarm: async () => {},
      });
      objs.set(name, c);
    }
    return c;
  };
  return {
    idFromName: (n) => ({ toString: () => n }) as unknown as DurableObjectId,
    get: (id) => {
      const c = getCore(id.toString());
      return {
        checkAndRecordWrite: () => c.checkAndRecordWrite(),
        checkAndRecordSearch: () => c.checkAndRecordSearch(),
        getDraft: () => c.getDraft(),
        addToDraft: (i) => c.addToDraft(i),
        clearDraft: (e) => c.clearDraft(e),
      };
    },
  };
}

function mockAuthD1(): D1Database {
  const members = [
    { organizationId: "org-alpha", userId: "user-alice", role: "owner", name: "Alpha Distributors", slug: "alpha" },
    { organizationId: "org-beta", userId: "user-bob", role: "owner", name: "Beta Enterprise", slug: "beta" },
  ];
  return {
    prepare(sql: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...v: unknown[]) { args = v; return stmt; },
        async first<T>() { const r = await stmt.all<T>(); return (r.results?.[0] ?? null) as T | null; },
        async all<T>() {
          if (sql.includes("FROM organization o") && sql.includes("WHERE m.userId = ?")) {
            const [uid] = args as [string];
            const rows = members.filter((m) => m.userId === uid).map((m) => ({ id: m.organizationId, name: m.name, slug: m.slug, role: m.role }));
            return { results: rows as T[], success: true, meta: {} };
          }
          return { results: [] as T[], success: true, meta: {} };
        },
        async run() { return { success: true, meta: {} }; },
      };
      return stmt as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;
}

function createMcpClient(ctx: TenantContext, sharedDeps: { kv: KVNamespace; userState: UserStateNamespaceLike; authDb: D1Database }) {
  const codec = createDestructiveStateCodec({ secret: "step17-integration-test-hmac-secret-32chars" });
  const deps: CreateTenantOrderDeps & typeof sharedDeps & { confirmationCodec: typeof codec } = {
    ...sharedDeps,
    confirmationCodec: codec,
  };
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "stockroom-integration", version: "1.0.0" });
      const resolveCtx = async () => ctx;
      registerNotesAndPrompts(server, resolveCtx, deps);
      registerSalesTools(server, resolveCtx, deps);
      registerDraftTools(server, resolveCtx, deps);
      registerEventsExtensionAndTools(server, resolveCtx, deps);
      registerCompanyTools(server, resolveCtx, deps);
      registerSkillsExtension(server, resolveCtx, { kv: deps.kv });
      return server;
    },
    { legacy: "stateless" },
  );

  let id = 1;
  return async (method: string, params: Record<string, unknown> = {}) => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
    };
    if (typeof params.name === "string") headers["Mcp-Name"] = params.name;
    if (typeof params.uri === "string") headers["Mcp-Name"] = params.uri;

    const req = new Request("https://learn-mcp-step-17.syedarohaba.workers.dev/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: id++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "integration-client", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const res = await handler.fetch(req);
    const txt = await res.text();
    const line = txt.split(/\r?\n/).find((l) => l.startsWith("data: "));
    return JSON.parse(line ? line.slice(6) : txt);
  };
}

describe("Step 17 End-to-End MCP Protocol Integration & Two-User Isolation", () => {
  beforeEach(() => {
    seq = 1;
    store = {
      customers: [
        { org_id: "org-alpha", customer_id: "1", customer_name: "Alpha Wholesale" },
        { org_id: "org-beta", customer_id: "1", customer_name: "Beta Logistics" },
      ],
      products: [
        { org_id: "org-alpha", product_id: "1", sku: "A-1", product_name: "Scanner X", current_price: "500.00" },
        { org_id: "org-beta", product_id: "1", sku: "B-1", product_name: "Scale Pro", current_price: "800.00" },
      ],
      orders: [
        { org_id: "org-alpha", order_id: "ORD-A1", customer_id: "1", order_date: "2026-12-10", status: "confirmed" },
      ],
      orderItems: [
        { org_id: "org-alpha", order_item_id: 1, order_id: "ORD-A1", product_id: "1", quantity: 1, unit_price: "500.00" },
      ],
    };
  });

  it("discovers tools, widgets, resources, prompts, and skills over MCP and keeps two users strictly isolated", async () => {
    const sharedDeps = { kv: mockKv(), userState: mockUserState(), authDb: mockAuthD1() };
    const alice = createMcpClient({ orgId: "org-alpha", userId: "user-alice", role: "owner", tier: "shared", dbBinding: "HYPERDRIVE" }, sharedDeps);
    const bob = createMcpClient({ orgId: "org-beta", userId: "user-bob", role: "owner", tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" }, sharedDeps);

    const toolsList = await alice("tools/list");
    const toolNames = (toolsList.result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(toolNames).toContain("list_orders");
    expect(toolNames).toContain("create_order");
    expect(toolNames).toContain("cancel_order");

    const resList = await alice("resources/list");
    const resUris = (resList.result.resources as Array<{ uri: string }>).map((r) => r.uri);
    expect(resUris).toContain("ui://stockroom/orders-table.html");
    expect(resUris).toContain("ui://stockroom/sales-chart.html");
    expect(resUris).toContain("ui://stockroom/order-form.html");

    const promptsList = await alice("prompts/list");
    expect(promptsList.result.prompts.length).toBeGreaterThanOrEqual(1);

    // Alice lists her company orders and creates a new order
    const aliceOrders1 = await alice("tools/call", { name: "list_orders", arguments: {} });
    expect(aliceOrders1.result.structuredContent.orders).toHaveLength(1);
    expect(aliceOrders1.result.structuredContent.orders[0].customer_name).toBe("Alpha Wholesale");

    const created = await alice("tools/call", {
      name: "create_order",
      arguments: { customer_id: 1, product_id: 1, quantity: 2 },
    });
    expect(created.result.isError).toBeUndefined();

    // Bob in Beta sees 0 Alpha orders and 0 Alpha notes
    const bobOrders = await bob("tools/call", { name: "list_orders", arguments: {} });
    expect(bobOrders.result.structuredContent.orgId).toBe("org-beta");
    expect(bobOrders.result.structuredContent.orders).toHaveLength(0);

    await alice("tools/call", {
      name: "create_note",
      arguments: { customerName: "Alpha Wholesale", companyName: "Alpha", content: "Private VIP margin note" },
    });
    const bobNotes = await bob("tools/call", { name: "list_notes", arguments: {} });
    expect(bobNotes.result.structuredContent.notes).toHaveLength(0);
  });
});
