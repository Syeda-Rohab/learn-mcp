import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { UserStateNamespaceLike } from "../../src/rateLimit";
import { UserStateCore } from "../../src/userState";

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
  { id: "org-alpha", name: "Alpha Distributors", slug: "alpha" },
  { id: "org-beta", name: "Beta Enterprise", slug: "beta" },
];

let mockMembers: MockMember[] = [];
const mockKv = new Map<string, string>();
const routedConnections: string[] = [];

const SHARED_CONN = "postgresql://app_runtime:mock@shared-neon:5432/neondb";
const ENT_CONN = "postgresql://app_runtime:mock@enterprise-neon:5432/neondb_enterprise";

interface OrderRow {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  draft_id: string | null;
}

interface OrderItemRow {
  org_id: string;
  order_id: string;
  product_id: string;
  unit_price: string;
  quantity: number;
}

interface DbStore {
  customers: Array<{ org_id: string; customer_id: string; customer_name: string }>;
  products: Array<{
    org_id: string;
    product_id: string;
    product_name: string;
    current_price: string;
  }>;
  orders: OrderRow[];
  orderItems: OrderItemRow[];
}

let sharedDb: DbStore;
let enterpriseDb: DbStore;
let virtualNowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

function resetStores() {
  virtualNowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
  mockMembers = [
    { id: "m-1", organizationId: "org-alpha", userId: "user-alice", role: "owner", createdAt: "2026-12-01" },
    { id: "m-2", organizationId: "org-alpha", userId: "user-maya", role: "member", createdAt: "2026-12-02" },
    { id: "m-3", organizationId: "org-beta", userId: "user-bob", role: "owner", createdAt: "2026-12-01" },
    { id: "m-4", organizationId: "org-alpha", userId: "user-shared", role: "member", createdAt: "2026-12-03" },
    { id: "m-5", organizationId: "org-beta", userId: "user-shared", role: "member", createdAt: "2026-12-03" },
  ];
  mockKv.clear();
  routedConnections.length = 0;

  sharedDb = {
    customers: [{ org_id: "org-alpha", customer_id: "1", customer_name: "Ayesha Alpha" }],
    products: [
      { org_id: "org-alpha", product_id: "10", product_name: "Alpha Notebook", current_price: "250.00" },
      { org_id: "org-alpha", product_id: "11", product_name: "Alpha Marker", current_price: "100.00" },
    ],
    orders: [],
    orderItems: [],
  };

  enterpriseDb = {
    customers: [{ org_id: "org-beta", customer_id: "2", customer_name: "Bilal Beta" }],
    products: [
      { org_id: "org-beta", product_id: "20", product_name: "Cold Sensor", current_price: "12000.00" },
    ],
    orders: [],
    orderItems: [],
  };
}

function createMockUserStateNamespace() {
  const objects = new Map<
    string,
    {
      core: UserStateCore;
      storageMap: Map<string, unknown>;
      alarmAt: number | null;
      queue: Promise<unknown>;
    }
  >();

  function getOrCreate(name: string) {
    let entry = objects.get(name);
    if (!entry) {
      const storageMap = new Map<string, unknown>();
      entry = {
        storageMap,
        alarmAt: null,
        queue: Promise.resolve(),
        core: null as unknown as UserStateCore,
      };
      const currentEntry = entry;
      currentEntry.core = new UserStateCore({
        now: () => virtualNowMs,
        async transaction(fn) {
          const kv = {
            async get<T>(key: string): Promise<T | undefined> {
              const v = storageMap.get(key);
              return v === undefined ? undefined : structuredClone(v as T);
            },
            async put<T>(key: string, value: T): Promise<void> {
              storageMap.set(key, structuredClone(value));
            },
            async delete(key: string): Promise<boolean> {
              return storageMap.delete(key);
            },
          };
          return fn(kv);
        },
        async setAlarm(ms: number) {
          currentEntry.alarmAt = ms;
        },
        async deleteAlarm() {
          currentEntry.alarmAt = null;
        },
      });
      objects.set(name, currentEntry);
    }
    return entry;
  }

  function enqueue<T>(name: string, task: (core: UserStateCore) => Promise<T>): Promise<T> {
    const entry = getOrCreate(name);
    const next = entry.queue.then(() => task(entry.core));
    entry.queue = next.catch(() => undefined);
    return next;
  }

  const namespace: UserStateNamespaceLike = {
    idFromName(name: string) {
      return {
        toString: () => name,
        equals: (other: DurableObjectId) => other.toString() === name,
        name,
      } as unknown as DurableObjectId;
    },
    get(id: DurableObjectId) {
      const name = id.toString();
      return {
        checkAndRecordWrite: () => enqueue(name, (c) => c.checkAndRecordWrite()),
        getDraft: () => enqueue(name, (c) => c.getDraft()),
        addToDraft: (input) => enqueue(name, (c) => c.addToDraft(input)),
        clearDraft: (expectedDraftId) => enqueue(name, (c) => c.clearDraft(expectedDraftId)),
      };
    },
  };

  return {
    namespace,
    listObjectNames: () => [...objects.keys()],
    getAlarmAt: (name: string) => objects.get(name)?.alarmAt ?? null,
    runAlarm: (name: string) => enqueue(name, (c) => c.handleAlarm()),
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
            const member = mockMembers.find((m) => m.userId === userId && m.organizationId === orgId);
            const org = mockOrgs.find((o) => o.id === orgId);
            return {
              results: member && org ? ([{ orgId: org.id, role: member.role }] as T[]) : [],
              success: true,
              meta: {},
            };
          }
          if (sql.includes("FROM organization o") && sql.includes("WHERE m.userId = ?")) {
            const [userId] = args as [string];
            const rows = mockMembers
              .filter((m) => m.userId === userId)
              .map((m) => {
                const org = mockOrgs.find((o) => o.id === m.organizationId)!;
                return { orgId: org.id, name: org.name, slug: org.slug, role: m.role };
              });
            return { results: rows as T[], success: true, meta: {} };
          }
          return { results: [] as T[], success: true, meta: {} };
        },
        async run() {
          return { success: true, meta: {} };
        },
      };
      return stmt as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;
}

function createMockKv(): KVNamespace {
  return {
    async get(key: string, type?: string) {
      const val = mockKv.get(key);
      if (val === undefined) return null;
      return type === "json" ? JSON.parse(val) : val;
    },
    async put(key: string, value: string) {
      mockKv.set(key, value);
    },
    async delete(key: string) {
      mockKv.delete(key);
    },
    async list(opts?: { prefix?: string }) {
      const prefix = opts?.prefix ?? "";
      const keys = [...mockKv.keys()]
        .filter((k) => k.startsWith(prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true };
    },
  } as unknown as KVNamespace;
}

vi.mock("cloudflare:workers", () => ({
  DurableObject: class MockDurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
  env: {
    HYPERDRIVE: { connectionString: "postgresql://app_runtime:mock@shared-neon:5432/neondb" },
    HYPERDRIVE_ENTERPRISE: {
      connectionString: "postgresql://app_runtime:mock@enterprise-neon:5432/neondb_enterprise",
    },
  },
}));

vi.mock("pg", () => {
  class MockClient {
    conn: string;
    rlsOrg: string | null = null;
    store: DbStore;

    constructor(opts: { connectionString: string }) {
      this.conn = opts.connectionString;
      this.store = this.conn.includes("enterprise-neon") ? enterpriseDb : sharedDb;
      routedConnections.push(this.conn);
    }
    async connect() {}
    async end() {}
    async query(sql: string, params: unknown[] = []) {
      const trimmed = sql.trim();
      if (trimmed === "BEGIN" || trimmed === "COMMIT" || trimmed === "ROLLBACK") {
        return { rows: [], rowCount: 0 };
      }
      if (trimmed.includes("set_config('app.current_org_id'")) {
        this.rlsOrg = String(params[0] ?? "");
        return { rows: [{ set_config: this.rlsOrg }], rowCount: 1 };
      }
      if (trimmed.includes("FROM company_tiers")) {
        return {
          rows: String(params[0]) === "org-beta" ? [{ tier: "enterprise" }] : [{ tier: "shared" }],
          rowCount: 1,
        };
      }

      const rlsOrg = this.rlsOrg;

      if (trimmed.includes("FROM orders") && trimmed.includes("draft_id = $2")) {
        const [orgId, draftId] = params as [string, string];
        const rows = this.store.orders.filter(
          (o) => o.org_id === orgId && o.org_id === rlsOrg && o.draft_id === draftId,
        );
        return { rows, rowCount: rows.length };
      }
      if (trimmed.includes("FROM order_items")) {
        const [orgId, orderId] = params as [string, string];
        const rows = this.store.orderItems.filter(
          (i) => i.org_id === orgId && i.org_id === rlsOrg && i.order_id === orderId,
        );
        return { rows, rowCount: rows.length };
      }
      if (trimmed.includes("FROM customers WHERE org_id = $1 AND customer_id = $2")) {
        const [orgId, customerId] = params as [string, string];
        const rows = this.store.customers.filter(
          (c) => c.org_id === orgId && c.org_id === rlsOrg && c.customer_id === String(customerId),
        );
        return { rows, rowCount: rows.length };
      }
      if (trimmed.includes("FROM products WHERE org_id = $1 AND product_id = $2")) {
        const [orgId, productId] = params as [string, string];
        const rows = this.store.products.filter(
          (p) => p.org_id === orgId && p.org_id === rlsOrg && p.product_id === String(productId),
        );
        return { rows, rowCount: rows.length };
      }
      if (trimmed.startsWith("INSERT INTO orders")) {
        const [orgId, orderId, customerId, draftId] = params as [
          string,
          string,
          string,
          string | null,
        ];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        if (
          draftId &&
          this.store.orders.some((o) => o.org_id === orgId && o.draft_id === draftId)
        ) {
          throw new Error("duplicate key value violates unique constraint orders_org_draft_id_idx");
        }
        this.store.orders.push({
          org_id: orgId,
          order_id: orderId,
          customer_id: String(customerId),
          order_date: "2026-12-10",
          draft_id: draftId,
        });
        return { rows: [], rowCount: 1 };
      }
      if (trimmed.startsWith("INSERT INTO order_items")) {
        const [orgId, orderId, productId, unitPrice, quantity] = params as [
          string,
          string,
          string,
          string,
          number,
        ];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        this.store.orderItems.push({
          org_id: orgId,
          order_id: orderId,
          product_id: String(productId),
          unit_price: String(unitPrice),
          quantity: Number(quantity),
        });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockClient };
});

async function createConnectedTestServer(
  userId: string,
  tokenOrgId: string | undefined,
  userState: UserStateNamespaceLike,
) {
  const { resolveTenantContext } = await import("../../src/tenant.js");
  const { registerCompanyTools } = await import("../../src/company.js");
  const { registerSalesTools } = await import("../../src/sales.js");
  const { registerNotesAndPrompts } = await import("../../src/notes.js");
  const { registerDraftTools } = await import("../../src/drafts.js");

  const authDb = createMockD1();
  const kv = createMockKv();
  let nextId = 1;

  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "step11-test", version: "1.0.0" });
      const resolveCtx = () =>
        resolveTenantContext({
          userId,
          tokenOrgId,
          authDb,
          resolveTier: async (orgId) =>
            orgId === "org-beta"
              ? { tier: "enterprise", dbBinding: "HYPERDRIVE_ENTERPRISE" }
              : { tier: "shared", dbBinding: "HYPERDRIVE" },
        });
      registerNotesAndPrompts(server, resolveCtx, { kv, userState });
      registerSalesTools(server, resolveCtx, { userState });
      registerDraftTools(server, resolveCtx, { userState });
      registerCompanyTools(server, resolveCtx, { authDb, kv, userState });
      return server;
    },
    { legacy: "stateless" },
  );

  async function rpc(method: string, params: Record<string, unknown> = {}) {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": method,
    };
    if (typeof params.name === "string") {
      headers["Mcp-Name"] = params.name;
    }

    const req = new Request("https://learn-mcp-step-11.syeda-rohab.workers.dev/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const res = await handler.fetch(req);
    const txt = await res.text();
    const dataLine = txt.split(/\r?\n/).find((l) => l.startsWith("data: "));
    const parsed = JSON.parse(dataLine ? dataLine.slice(6) : txt) as Record<string, unknown>;
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(parsed)}`);
    return parsed;
  }

  return { rpc };
}

describe("Step 11 UserState Durable Object (drafts, alarms, 20/min rate limit, idempotency & tenant isolation)", () => {
  beforeEach(resetStores);

  it("isolates UserState by org:<orgId>:user:<userId> even when two companies share a userId", async () => {
    const doMock = createMockUserStateNamespace();
    const inAlpha = await createConnectedTestServer("user-shared", "org-alpha", doMock.namespace);
    const inBeta = await createConnectedTestServer("user-shared", "org-beta", doMock.namespace);

    const addAlpha = (await inAlpha.rpc("tools/call", {
      name: "add_to_draft",
      arguments: { customer_id: "1", product_id: "10", quantity: 2 },
    })) as { result: { isError?: boolean } };
    expect(addAlpha.result.isError).toBeUndefined();

    const betaView = (await inBeta.rpc("tools/call", {
      name: "view_draft",
      arguments: {},
    })) as { result: { structuredContent: { hasDraft: boolean; draft: unknown } } };
    expect(betaView.result.structuredContent.hasDraft).toBe(false);
    expect(betaView.result.structuredContent.draft).toBeNull();

    // Verify exact Durable Object key format from verified org + user claims:
    expect(doMock.listObjectNames()).toEqual([
      "org:org-alpha:user:user-shared",
      "org:org-beta:user:user-shared",
    ]);

    // Same-company users stay isolated from each other too:
    const maya = await createConnectedTestServer("user-maya", "org-alpha", doMock.namespace);
    const mayaView = (await maya.rpc("tools/call", {
      name: "view_draft",
      arguments: {},
    })) as { result: { structuredContent: { hasDraft: boolean } } };
    expect(mayaView.result.structuredContent.hasDraft).toBe(false);
  });

  it("enforces strict 20 writes/minute limit on simultaneous bursts without leaking across users", async () => {
    const doMock = createMockUserStateNamespace();
    const alice = await createConnectedTestServer("user-alice", "org-alpha", doMock.namespace);
    const bob = await createConnectedTestServer("user-bob", "org-beta", doMock.namespace);

    // Fire 25 truly simultaneous write calls in one burst:
    const burst = await Promise.all(
      Array.from({ length: 25 }, (_, idx) =>
        alice.rpc("tools/call", {
          name: "create_note",
          arguments: {
            customerName: `Cust ${idx}`,
            companyName: "Alpha",
            content: `Burst call ${idx}`,
          },
        }),
      ),
    );

    const results = burst as Array<{ result: { isError?: boolean; content: Array<{ text: string }> } }>;
    const succeeded = results.filter((r) => !r.result.isError);
    const blocked = results.filter((r) => r.result.isError);

    expect(succeeded).toHaveLength(20);
    expect(blocked).toHaveLength(5);
    expect(blocked[0].result.content[0].text).toContain("at most 20 write-tool calls per minute");
    expect(blocked[0].result.content[0].text).toContain("Try again in");

    // Read tool (`view_draft`) still works cleanly and Bob has full quota:
    const aliceRead = (await alice.rpc("tools/call", {
      name: "view_draft",
      arguments: {},
    })) as { result: { isError?: boolean } };
    expect(aliceRead.result.isError).toBeUndefined();

    const bobWrite = (await bob.rpc("tools/call", {
      name: "add_to_draft",
      arguments: { customer_id: "2", product_id: "20", quantity: 1 },
    })) as { result: { isError?: boolean } };
    expect(bobWrite.result.isError).toBeUndefined();

    // Advancing clock by 61 seconds refills Alice's quota:
    virtualNowMs += 61_000;
    const aliceAfterWindow = (await alice.rpc("tools/call", {
      name: "create_note",
      arguments: { customerName: "After", companyName: "Alpha", content: "Quota reset" },
    })) as { result: { isError?: boolean } };
    expect(aliceAfterWindow.result.isError).toBeUndefined();
  });

  it("persists multi-step drafts, expires stale drafts via 24h alarm, and guarantees idempotent submit_draft", async () => {
    const doMock = createMockUserStateNamespace();
    const alice = await createConnectedTestServer("user-alice", "org-alpha", doMock.namespace);

    // 1. Build a multi-item draft across calls & verify 24h alarm cleanup:
    await alice.rpc("tools/call", {
      name: "add_to_draft",
      arguments: { customer_id: "1", product_id: "10", quantity: 2 },
    });
    const alarmAt = doMock.getAlarmAt("org:org-alpha:user:user-alice");
    expect(alarmAt).toBe(virtualNowMs + 24 * 60 * 60 * 1000);

    virtualNowMs += 24 * 60 * 60 * 1000 + 1;
    await doMock.runAlarm("org:org-alpha:user:user-alice");

    const afterAlarm = (await alice.rpc("tools/call", {
      name: "view_draft",
      arguments: {},
    })) as { result: { structuredContent: { hasDraft: boolean } } };
    expect(afterAlarm.result.structuredContent.hasDraft).toBe(false);

    // 2. Build a new multi-item draft and submit it idempotently:
    await alice.rpc("tools/call", {
      name: "add_to_draft",
      arguments: { customer_id: "1", product_id: "10", quantity: 3 },
    });
    await alice.rpc("tools/call", {
      name: "add_to_draft",
      arguments: { product_id: "11", quantity: 4 },
    });

    const beforeSubmit = (await alice.rpc("tools/call", {
      name: "view_draft",
      arguments: {},
    })) as { result: { structuredContent: { draft: { draftId: string; items: unknown[] } } } };
    const draftId = beforeSubmit.result.structuredContent.draft.draftId;
    expect(beforeSubmit.result.structuredContent.draft.items).toHaveLength(2);

    const submit1 = (await alice.rpc("tools/call", {
      name: "submit_draft",
      arguments: {},
    })) as {
      result: {
        structuredContent: {
          submitted: boolean;
          idempotentReplay: boolean;
          order: { order_id: string; items: unknown[] };
        };
      };
    };
    expect(submit1.result.structuredContent.submitted).toBe(true);
    expect(submit1.result.structuredContent.idempotentReplay).toBe(false);
    expect(submit1.result.structuredContent.order.items).toHaveLength(2);
    expect(sharedDb.orders).toHaveLength(1);
    expect(sharedDb.orderItems).toHaveLength(2);

    // Draft is cleared only after submit succeeds:
    const afterSubmit = (await alice.rpc("tools/call", {
      name: "view_draft",
      arguments: {},
    })) as { result: { structuredContent: { hasDraft: boolean } } };
    expect(afterSubmit.result.structuredContent.hasDraft).toBe(false);

    // 3. Simulate transient failure after Neon save before draft clear, then retry submit_draft:
    const retryDraftId = "draft-retry-test";
    const { createTenantOrder } = await import("../../src/sales.js");
    const firstSave = await createTenantOrder(
      {
        orgId: "org-alpha",
        userId: "user-alice",
        role: "owner",
        tier: "shared",
        dbBinding: "HYPERDRIVE",
      },
      { customerId: "1", items: [{ productId: "10", quantity: 2 }], draftId: retryDraftId },
    );
    expect("order" in firstSave && firstSave.alreadySubmitted).toBe(false);
    const replaySave = await createTenantOrder(
      {
        orgId: "org-alpha",
        userId: "user-alice",
        role: "owner",
        tier: "shared",
        dbBinding: "HYPERDRIVE",
      },
      { customerId: "1", items: [{ productId: "10", quantity: 2 }], draftId: retryDraftId },
    );
    expect("order" in replaySave && replaySave.alreadySubmitted).toBe(true);
    if ("order" in firstSave && "order" in replaySave) {
      expect(replaySave.order.order_id).toBe(firstSave.order.order_id);
    }
    expect(sharedDb.orders).toHaveLength(2);
  });

  it("blocks removed/unauthorized members and never accepts org_id or user_id inputs", async () => {
    const doMock = createMockUserStateNamespace();
    const unauthorized = await createConnectedTestServer("user-maya", "org-beta", doMock.namespace);
    const unauthRes = (await unauthorized.rpc("tools/call", {
      name: "view_draft",
      arguments: {},
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(unauthRes.result.isError).toBe(true);
    expect(unauthRes.result.content[0].text).toContain("not an active member");

    const alice = await createConnectedTestServer("user-alice", "org-alpha", doMock.namespace);
    const toolsRes = (await alice.rpc("tools/list")) as {
      result: { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> };
    };
    const names = toolsRes.result.tools.map((t) => t.name);
    for (const reqTool of ["add_to_draft", "view_draft", "clear_draft", "submit_draft"]) {
      expect(names).toContain(reqTool);
    }

    for (const tool of toolsRes.result.tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(props, `Tool ${tool.name} must not accept ${forbidden}`).not.toContain(forbidden);
      }
    }

    const mig007 = fs.readFileSync(
      path.join(process.cwd(), "db", "migrations", "007_order_draft_idempotency.sql"),
      "utf8",
    );
    expect(mig007).toContain("draft_id TEXT");
    expect(mig007).toContain("orders_org_draft_id_idx");
  });
});
