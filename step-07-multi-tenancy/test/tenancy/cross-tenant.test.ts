import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";

// In-memory mock state representing D1 auth, KV store, and two isolated Postgres targets (shared + enterprise).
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

interface MockUser {
  id: string;
  email: string;
  emailVerified: boolean;
}

interface MockInvitation {
  id: string;
  organizationId: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  inviterId: string;
}

const mockOrgs: MockOrg[] = [
  { id: "org-shared-a", name: "Alpha Distributors", slug: "alpha-dist" },
  { id: "org-ent-b", name: "Beta Enterprise Retail", slug: "beta-ent" },
];

const mockUsers: MockUser[] = [
  { id: "user-alice", email: "alice@alpha.test", emailVerified: true },
  { id: "user-bob", email: "bob@beta.test", emailVerified: true },
  { id: "user-amir", email: "amir@alpha.test", emailVerified: true },
];

let mockMembers: MockMember[] = [];
let mockInvitations: MockInvitation[] = [];
const mockKv = new Map<string, string>();
const routedConnections: string[] = [];

const SHARED_CONN = "postgresql://app_runtime:mock@shared-neon:5432/neondb";
const ENT_CONN = "postgresql://app_runtime:mock@enterprise-neon:5432/neondb";

interface MockPgStore {
  customers: Array<{ org_id: string; customer_id: string; customer_name: string }>;
  products: Array<{ org_id: string; product_id: string; product_name: string; current_price: string }>;
  orders: Array<{ org_id: string; order_id: string; customer_id: string; order_date: string }>;
  orderItems: Array<{ org_id: string; order_id: string; product_id: string; unit_price: string; quantity: number }>;
  settings: Map<string, { org_id: string; currency: string; fiscal_year_start: number; sales_threshold: number }>;
}

let sharedStore: MockPgStore;
let enterpriseStore: MockPgStore;

function resetStores() {
  mockMembers = [
    { id: "m-1", organizationId: "org-shared-a", userId: "user-alice", role: "owner", createdAt: "2026-12-01" },
    { id: "m-2", organizationId: "org-shared-a", userId: "user-amir", role: "admin", createdAt: "2026-12-02" },
    { id: "m-3", organizationId: "org-ent-b", userId: "user-bob", role: "owner", createdAt: "2026-12-01" },
  ];
  mockInvitations = [];
  mockKv.clear();
  routedConnections.length = 0;

  sharedStore = {
    customers: [
      { org_id: "org-shared-a", customer_id: "1", customer_name: "Alpha Customer" },
      // Another shared-tier neighbor company on the exact same shared DB:
      { org_id: "org-shared-c", customer_id: "99", customer_name: "Charlie Neighbor" },
    ],
    products: [
      { org_id: "org-shared-a", product_id: "10", product_name: "Notebook", current_price: "250.00" },
      { org_id: "org-shared-c", product_id: "90", product_name: "Secret Product", current_price: "999.00" },
    ],
    orders: [
      { org_id: "org-shared-a", order_id: "ORD-ALPHA-1", customer_id: "1", order_date: "2026-12-05" },
      { org_id: "org-shared-c", order_id: "ORD-CHARLIE-9", customer_id: "99", order_date: "2026-12-06" },
    ],
    orderItems: [
      { org_id: "org-shared-a", order_id: "ORD-ALPHA-1", product_id: "10", unit_price: "250.00", quantity: 2 },
      { org_id: "org-shared-c", order_id: "ORD-CHARLIE-9", product_id: "90", unit_price: "999.00", quantity: 5 },
    ],
    settings: new Map([
      ["org-shared-a", { org_id: "org-shared-a", currency: "PKR", fiscal_year_start: 7, sales_threshold: 5000 }],
    ]),
  };

  enterpriseStore = {
    customers: [
      { org_id: "org-ent-b", customer_id: "501", customer_name: "Beta Enterprise HQ" },
    ],
    products: [
      { org_id: "org-ent-b", product_id: "601", product_name: "Enterprise Pallet", current_price: "12000.00" },
    ],
    orders: [
      { org_id: "org-ent-b", order_id: "ORD-BETA-1", customer_id: "501", order_date: "2026-12-08" },
    ],
    orderItems: [
      { org_id: "org-ent-b", order_id: "ORD-BETA-1", product_id: "601", unit_price: "12000.00", quantity: 3 },
    ],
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
          if (sql.includes("FROM organization o") && sql.includes("WHERE m.userId = ?") && sql.includes("ORDER BY o.name")) {
            const [userId] = args as [string];
            const rows = mockMembers
              .filter((m) => m.userId === userId)
              .map((m) => {
                const o = mockOrgs.find((x) => x.id === m.organizationId)!;
                return { orgId: o.id, name: o.name, slug: o.slug, role: m.role };
              });
            return { results: rows as T[] };
          }
          if (sql.includes("FROM organization o") && sql.includes("WHERE m.userId = ?")) {
            const [userId] = args as [string];
            const m = mockMembers.find((x) => x.userId === userId);
            const o = m ? mockOrgs.find((x) => x.id === m.organizationId) : undefined;
            return { results: (m && o ? [{ orgId: o.id, role: m.role }] : []) as T[] };
          }
          if (sql.includes("FROM member m") && sql.includes("INNER JOIN user u") && sql.includes("WHERE m.organizationId = ? AND LOWER(u.email) = ?")) {
            const [orgId, email] = args as [string, string];
            const u = mockUsers.find((x) => x.email.toLowerCase() === email.toLowerCase());
            const m = u ? mockMembers.find((x) => x.organizationId === orgId && x.userId === u.id) : undefined;
            return { results: (m && u ? [{ id: m.id, memberId: m.id, userId: u.id, role: m.role }] : []) as T[] };
          }
          if (sql.includes("COUNT(*) AS count FROM member WHERE organizationId = ? AND role = 'owner'")) {
            const [orgId] = args as [string];
            const count = mockMembers.filter((m) => m.organizationId === orgId && m.role === "owner").length;
            return { results: [{ count }] as T[] };
          }
          return { results: [] as T[] };
        },
        async run() {
          if (sql.startsWith("INSERT INTO invitation")) {
            const [id, organizationId, email, role, expiresAt, inviterId] = args as [
              string, string, string, string, string, string,
            ];
            mockInvitations.push({ id, organizationId, email, role, status: "pending", expiresAt, inviterId });
          } else if (sql.startsWith("DELETE FROM member")) {
            const [memberId, orgId] = args as [string, string];
            mockMembers = mockMembers.filter((m) => !(m.id === memberId && m.organizationId === orgId));
          }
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

      // Forced RLS: queries outside a tenant transaction see zero rows.
      const rlsOrg = this.inTx ? this.activeOrgId : null;
      if (!rlsOrg) {
        return { rows: [], rowCount: 0 };
      }

      // Planted-bug simulation: even if a query omits `WHERE org_id`, RLS enforces `o.org_id === rlsOrg`!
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

      if (sql.includes("COUNT(DISTINCT o.order_id) AS orders")) {
        const orders = this.store.orders.filter((o) => o.org_id === rlsOrg);
        const items = this.store.orderItems.filter((oi) => oi.org_id === rlsOrg);
        const unitsSold = items.reduce((s, i) => s + i.quantity, 0);
        const revenue = items.reduce((s, i) => s + Number(i.unit_price) * i.quantity, 0);
        return {
          rows: [{ orders: String(orders.length), units_sold: String(unitsSold), revenue: String(revenue) }],
          rowCount: 1,
        };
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
        this.store.orders.push({ org_id: orgId, order_id: orderId, customer_id: customerId, order_date: "2026-12-09" });
        return { rows: [], rowCount: 1 };
      }

      if (sql.startsWith("INSERT INTO order_items")) {
        const [orgId, orderId, productId, price, qty] = values as [string, string, string, string, number];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        this.store.orderItems.push({ org_id: orgId, order_id: orderId, product_id: productId, unit_price: price, quantity: qty });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM public.tenants")) {
        const orgId = String(values[0] ?? "");
        if (orgId === "org-ent-b") {
          return { rows: [{ tier: "enterprise", db_binding: "HYPERDRIVE_ENTERPRISE" }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }

      if (sql.includes("FROM company_settings")) {
        const row = this.store.settings.get(rlsOrg);
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }

      if (sql.startsWith("INSERT INTO company_settings")) {
        const [orgId, currency, fiscalYearStart, salesThreshold] = values as [string, string, number, number];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        const row = { org_id: orgId, currency, fiscal_year_start: fiscalYearStart, sales_threshold: salesThreshold };
        this.store.settings.set(orgId, row);
        return { rows: [row], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockClient };
});

type RegisteredTool = {
  config: { inputSchema?: { shape?: Record<string, unknown> } };
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content: Array<{ type: string; text: string }>;
  }>;
};

type RegisteredResource = {
  listCallback: () => Promise<{ resources: Array<{ uri: string }> }>;
  readCallback: (uri: URL, vars: Record<string, string>) => Promise<{
    contents: Array<{ text: string }>;
  }>;
};

async function buildServerFor(userId: string, tokenOrgId?: string) {
  const { resolveTenantContext } = await import("../../src/tenant.js");
  const { registerNotesAndPrompts } = await import("../../src/notes.js");
  const { registerSalesTools } = await import("../../src/sales.js");
  const { registerCompanyTools } = await import("../../src/company.js");

  const authDb = createMockD1();
  const kv = createMockKv();
  const tools = new Map<string, RegisteredTool>();
  let noteResource: RegisteredResource | null = null;

  const fakeServer = {
    registerTool(name: string, config: RegisteredTool["config"], handler: RegisteredTool["handler"]) {
      tools.set(name, { config, handler });
    },
    registerResource(_name: string, template: { listCallback: RegisteredResource["listCallback"] }, _meta: unknown, readCallback: RegisteredResource["readCallback"]) {
      noteResource = { listCallback: template.listCallback, readCallback };
    },
    registerPrompt() {},
    sendResourceListChanged() {},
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

  registerNotesAndPrompts(fakeServer, resolveCtx, kv);
  registerSalesTools(fakeServer, resolveCtx);
  registerCompanyTools(fakeServer, resolveCtx, { authDb, kv });

  return { tools, noteResource: noteResource!, resolveCtx };
}

describe("Step 07 tenant helpers & runtime authorization", () => {
  beforeEach(resetStores);

  it("builds tenant-scoped KV keys, DO names, and TenantEnvelope cleanly", async () => {
    const { tenantKey, tenantObjectName, createTenantEnvelope } = await import("../../src/tenant.js");
    const ctx = { orgId: "org-shared-a", userId: "user-alice" };
    expect(tenantKey(ctx, "settings")).toBe("org:org-shared-a:settings");
    expect(tenantKey(ctx, "note", "123")).toBe("org:org-shared-a:note:123");
    expect(tenantObjectName(ctx)).toBe("org:org-shared-a:user:user-alice");
    expect(tenantObjectName(ctx, "org")).toBe("org:org-shared-a");
    expect(createTenantEnvelope(ctx, "req-1")).toEqual({
      orgId: "org-shared-a",
      userId: "user-alice",
      requestId: "req-1",
    });

    expect(() => tenantKey(ctx, "bad:segment")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();
  });

  it("blocks access immediately when a member is removed or switches to an unauthorized company", async () => {
    // Unauthorized company switch in token fails immediately:
    const badSwitch = await buildServerFor("user-alice", "org-ent-b");
    await expect(badSwitch.resolveCtx()).rejects.toThrow("Access denied");

    // Admin removes Amir from org-shared-a; Amir's next tool call fails closed:
    const alice = await buildServerFor("user-alice", "org-shared-a");
    const amir = await buildServerFor("user-amir", "org-shared-a");

    const beforeRemove = await amir.tools.get("list_orders")!.handler({ limit: 5 });
    expect(beforeRemove.isError).toBeUndefined();

    const removeRes = await alice.tools.get("remove_member")!.handler({
      memberEmail: "amir@alpha.test",
    });
    expect(removeRes.isError).toBeUndefined();

    await expect(amir.tools.get("list_orders")!.handler({ limit: 5 })).rejects.toThrow(
      "Access denied: user is not an active member of this company.",
    );
  });

  it("refuses admin tools immediately when an admin is demoted to member", async () => {
    const amir = await buildServerFor("user-amir", "org-shared-a");
    const adminRes = await amir.tools.get("update_company_settings")!.handler({
      currency: "USD",
      fiscalYearStart: 1,
      salesThreshold: 25000,
    });
    expect(adminRes.isError).toBeUndefined();

    // Demote Amir directly in D1 membership table
    mockMembers = mockMembers.map((m) =>
      m.userId === "user-amir" ? { ...m, role: "member" } : m,
    );

    const demotedRes = await amir.tools.get("update_company_settings")!.handler({
      currency: "EUR",
      fiscalYearStart: 1,
      salesThreshold: 1000,
    });
    expect(demotedRes.isError).toBe(true);
    expect(demotedRes.content[0].text).toContain("403 Forbidden");

    const demotedInvite = await amir.tools.get("invite_member")!.handler({
      email: "new@alpha.test",
      role: "member",
    });
    expect(demotedInvite.isError).toBe(true);
  });

  it("accepts no org_id or user_id parameter on any registered tool", async () => {
    const alice = await buildServerFor("user-alice", "org-shared-a");
    for (const [name, tool] of alice.tools.entries()) {
      const keys = Object.keys(tool.config.inputSchema?.shape ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(keys, `Tool ${name} must not accept ${forbidden}`).not.toContain(forbidden);
      }
    }
  });
});

describe("Step 07 cross-tenant isolation (shared-tier + enterprise-tier)", () => {
  beforeEach(resetStores);

  it("routes shared-tier and enterprise-tier tenants to distinct Hyperdrive pools without tool awareness", async () => {
    const alpha = await buildServerFor("user-alice", "org-shared-a");
    const beta = await buildServerFor("user-bob", "org-ent-b");

    const alphaOrders = JSON.parse(
      (await alpha.tools.get("list_orders")!.handler({ limit: 10 })).content[0].text,
    );
    const betaOrders = JSON.parse(
      (await beta.tools.get("list_orders")!.handler({ limit: 10 })).content[0].text,
    );

    expect(alphaOrders.orders.map((o: { order_id: string }) => o.order_id)).toEqual(["ORD-ALPHA-1"]);
    expect(betaOrders.orders.map((o: { order_id: string }) => o.order_id)).toEqual(["ORD-BETA-1"]);
    expect(routedConnections).toEqual([SHARED_CONN, ENT_CONN]);

    // Shared neighbor org-shared-c on the SAME shared Postgres is also invisible to org-shared-a:
    expect(alphaOrders.orders.some((o: { order_id: string }) => o.order_id === "ORD-CHARLIE-9")).toBe(false);

    // Cross-tenant create_order attempt using org-ent-b IDs from org-shared-a fails identically:
    const crossCreate = await alpha.tools.get("create_order")!.handler({
      customer_id: "501",
      product_id: "601",
      quantity: 1,
    });
    expect(crossCreate.isError).toBe(true);
    expect(crossCreate.content[0].text).toBe("Customer not found.");
  });

  it("isolates KV notes, note:// resources, and KV company settings across companies", async () => {
    const alpha = await buildServerFor("user-alice", "org-shared-a");
    const beta = await buildServerFor("user-bob", "org-ent-b");

    const created = await alpha.tools.get("create_note")!.handler({
      customerName: "Alpha Buyer",
      companyName: "Alpha Distributors",
      content: "Confidential Alpha discount 20%",
    });
    const noteId = (created.structuredContent!.note as { id: string }).id;

    // Beta cannot list, get, delete, or read resource URI for Alpha's guessed note UUID:
    const betaList = await beta.tools.get("list_notes")!.handler({ limit: 10 });
    expect((betaList.structuredContent!.notes as unknown[]).length).toBe(0);

    const betaGet = await beta.tools.get("get_note")!.handler({ id: noteId });
    expect(betaGet.isError).toBe(true);

    const betaResourceList = await beta.noteResource.listCallback();
    expect(betaResourceList.resources).toHaveLength(0);

    const betaResourceRead = await beta.noteResource.readCallback(
      new URL(`note://${noteId}`),
      { id: noteId },
    );
    expect(betaResourceRead.contents[0].text).toBe("Note not found.");

    // Settings KV cache keys are isolated per tenant and invalidated on update:
    const alphaSettings = JSON.parse(
      (await alpha.tools.get("get_company_settings")!.handler({})).content[0].text,
    );
    const betaSettings = JSON.parse(
      (await beta.tools.get("get_company_settings")!.handler({})).content[0].text,
    );
    expect(alphaSettings.settings.currency).toBe("PKR");
    expect(betaSettings.settings.currency).toBe("USD");
  });

  it("blocks cross-tenant rows under forced RLS even when a query omits its WHERE clause (planted bug)", async () => {
    const { withTenantDb } = await import("../../src/tenantRouter.js");
    const alpha = await buildServerFor("user-alice", "org-shared-a");
    const ctx = await alpha.resolveCtx();

    // Planted bug: query has NO `WHERE org_id = $1`, yet forced RLS (`set_config`) isolates sharedStore to org-shared-a only.
    const rows = await withTenantDb(ctx, async (db) => {
      const res = await db.query<{ order_id: string }>("SELECT order_id FROM orders o");
      return res.rows;
    });

    expect(rows.map((r) => r.order_id)).toEqual(["ORD-ALPHA-1"]);
    expect(rows.some((r) => r.order_id === "ORD-CHARLIE-9")).toBe(false);
  });

  it("verifies architecture boundaries and 004_tenants_and_settings.sql forced RLS", () => {
    const salesSrc = fs.readFileSync(path.join(process.cwd(), "src", "sales.ts"), "utf8");
    const companySrc = fs.readFileSync(path.join(process.cwd(), "src", "company.ts"), "utf8");
    const mig004 = fs.readFileSync(
      path.join(process.cwd(), "db", "migrations", "004_tenants_and_settings.sql"),
      "utf8",
    );

    // Tools never import pg Client directly — only tenantRouter does:
    expect(salesSrc).not.toContain('from "pg"');
    expect(companySrc).not.toContain('from "pg"');

    for (const table of ["tenants", "company_settings"]) {
      expect(mig004).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(mig004).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
    }
  });

  it("resolves enterprise vs shared tier from public.tenants and caches in KV", async () => {
    const { resolveTenantTier } = await import("../../src/tenantRouter.js");
    const kv = createMockKv();
    const fakeHyperdrive = { connectionString: SHARED_CONN } as Hyperdrive;

    const ent = await resolveTenantTier("org-ent-b", {
      kv,
      sharedHyperdrive: fakeHyperdrive,
    });
    expect(ent).toEqual({ tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" });
    expect(mockKv.get("org:org-ent-b:tier")).toContain("HYPERDRIVE_ENTERPRISE");

    const shared = await resolveTenantTier("org-shared-a", {
      kv,
      sharedHyperdrive: fakeHyperdrive,
    });
    expect(shared).toEqual({ tier: "shared", dbBinding: "HYPERDRIVE" });
  });
});
