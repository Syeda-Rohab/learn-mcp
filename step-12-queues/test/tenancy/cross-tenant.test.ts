import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import {
  DLQ_IMPORT_QUEUE,
  handleImportQueueBatch,
  IMPORT_BATCH_SIZE,
  MAIN_IMPORT_QUEUE,
  registerImportTools,
  type ImportBatchMessage,
  type QueueMessageLike,
} from "../../src/imports";
import type { UserStateNamespaceLike } from "../../src/rateLimit";
import { UserStateCore } from "../../src/userState";

interface MockMember {
  id: string;
  organizationId: string;
  userId: string;
  role: string;
  createdAt: string;
}

const mockOrgs = [
  { id: "org-alpha", name: "Alpha Distributors", slug: "alpha" },
  { id: "org-beta", name: "Beta Enterprise", slug: "beta" },
];

let mockMembers: MockMember[] = [];
const mockKv = new Map<string, string>();

const SHARED_CONN = "postgresql://app_runtime:mock@shared-neon:5432/neondb";
const ENT_CONN = "postgresql://app_runtime:mock@enterprise-neon:5432/neondb_enterprise";

interface ImportRow {
  org_id: string;
  import_id: string;
  user_id: string;
  status: string;
  total_rows: number;
  done_rows: number;
  failed_rows: number;
  refusal_reason: string | null;
  updated_at: string;
}

interface ImportResultRow {
  org_id: string;
  import_id: string;
  row_number: number;
  status: "done" | "failed";
  order_id: string | null;
  error_reason: string | null;
  raw_preview: string | null;
}

interface OrderRow {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
  import_id: string | null;
  import_row: number | null;
}

interface OrderItemRow {
  org_id: string;
  order_id: string;
  product_id: string;
  unit_price: string;
  quantity: number;
}

interface DbStore {
  customers: Array<{ org_id: string; customer_id: string; customer_name: string; customer_email: string }>;
  products: Array<{
    org_id: string;
    product_id: string;
    product_name: string;
    sku: string;
    current_price: string;
  }>;
  orders: OrderRow[];
  orderItems: OrderItemRow[];
  imports: ImportRow[];
  importResults: ImportResultRow[];
}

let sharedDb: DbStore;
let enterpriseDb: DbStore;

function resetStores() {
  mockMembers = [
    { id: "m-1", organizationId: "org-alpha", userId: "user-alice", role: "owner", createdAt: "2026-12-01" },
    { id: "m-2", organizationId: "org-alpha", userId: "user-maya", role: "member", createdAt: "2026-12-02" },
    { id: "m-3", organizationId: "org-beta", userId: "user-bob", role: "owner", createdAt: "2026-12-01" },
  ];
  mockKv.clear();

  sharedDb = {
    customers: [
      {
        org_id: "org-alpha",
        customer_id: "1",
        customer_name: "Ayesha Alpha",
        customer_email: "ayesha@alpha.test",
      },
    ],
    products: [
      {
        org_id: "org-alpha",
        product_id: "10",
        product_name: "Alpha Notebook",
        sku: "SKU-ALPHA-01",
        current_price: "250.00",
      },
      {
        org_id: "org-alpha",
        product_id: "11",
        product_name: "Alpha Pen Set",
        sku: "SKU-ALPHA-02",
        current_price: "120.00",
      },
    ],
    orders: [],
    orderItems: [],
    imports: [],
    importResults: [],
  };

  enterpriseDb = {
    customers: [
      {
        org_id: "org-beta",
        customer_id: "2",
        customer_name: "Bilal Beta",
        customer_email: "bilal@beta.test",
      },
    ],
    products: [
      {
        org_id: "org-beta",
        product_id: "20",
        product_name: "Cold Sensor Pro",
        sku: "SKU-BETA-01",
        current_price: "12000.00",
      },
    ],
    orders: [],
    orderItems: [],
    imports: [],
    importResults: [],
  };
}

function createMockUserStateNamespace(): UserStateNamespaceLike {
  const objects = new Map<string, { core: UserStateCore; alarmAt: number | null; queue: Promise<unknown> }>();

  function getOrCreate(name: string) {
    let entry = objects.get(name);
    if (!entry) {
      const map = new Map<string, unknown>();
      entry = { alarmAt: null, queue: Promise.resolve(), core: null as unknown as UserStateCore };
      const ref = entry;
      ref.core = new UserStateCore({
        async transaction(fn) {
          return fn({
            async get<T>(key: string) {
              const v = map.get(key);
              return v === undefined ? undefined : structuredClone(v as T);
            },
            async put<T>(key: string, value: T) {
              map.set(key, structuredClone(value));
            },
            async delete(key: string) {
              return map.delete(key);
            },
          });
        },
        async setAlarm(ms) {
          ref.alarmAt = ms;
        },
        async deleteAlarm() {
          ref.alarmAt = null;
        },
      });
      objects.set(name, entry);
    }
    return entry;
  }

  function enqueue<T>(name: string, fn: (core: UserStateCore) => Promise<T>): Promise<T> {
    const entry = getOrCreate(name);
    const p = entry.queue.then(() => fn(entry.core));
    entry.queue = p.catch(() => undefined);
    return p;
  }

  return {
    idFromName(name) {
      return {
        toString: () => name,
        equals: (o: DurableObjectId) => o.toString() === name,
        name,
      } as unknown as DurableObjectId;
    },
    get(id) {
      const name = id.toString();
      return {
        checkAndRecordWrite: () => enqueue(name, (c) => c.checkAndRecordWrite()),
        getDraft: () => enqueue(name, (c) => c.getDraft()),
        addToDraft: (input) => enqueue(name, (c) => c.addToDraft(input)),
        clearDraft: (idExpected) => enqueue(name, (c) => c.clearDraft(idExpected)),
      };
    },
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
          const r = await stmt.all<T>();
          return (r.results?.[0] ?? null) as T | null;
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
          if (sql.includes("FROM member") && sql.includes("WHERE userId = ? AND organizationId = ?")) {
            const [userId, orgId] = args as [string, string];
            const member = mockMembers.find((m) => m.userId === userId && m.organizationId === orgId);
            return { results: member ? ([{ role: member.role }] as T[]) : [], success: true, meta: {} };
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

      if (trimmed.startsWith("INSERT INTO public.imports")) {
        const [orgId, importId, userId, totalRows] = params as [string, string, string, number];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        this.store.imports.push({
          org_id: orgId,
          import_id: importId,
          user_id: userId,
          status: "queued",
          total_rows: Number(totalRows),
          done_rows: 0,
          failed_rows: 0,
          refusal_reason: null,
          updated_at: "2026-12-10T15:00:00Z",
        });
        return { rows: [], rowCount: 1 };
      }

      if (trimmed.includes("SELECT status") && trimmed.includes("FROM public.imports")) {
        const [orgId, importId] = params as [string, string];
        const rows = this.store.imports.filter(
          (i) => i.org_id === orgId && i.org_id === rlsOrg && i.import_id === importId,
        );
        return { rows, rowCount: rows.length };
      }

      if (trimmed.includes("FROM public.imports") && trimmed.includes("AND user_id = $3")) {
        const [orgId, importId, userId] = params as [string, string, string];
        const rows = this.store.imports.filter(
          (i) =>
            i.org_id === orgId &&
            i.org_id === rlsOrg &&
            i.import_id === importId &&
            i.user_id === userId,
        );
        return { rows, rowCount: rows.length };
      }

      if (trimmed.startsWith("UPDATE public.imports") && trimmed.includes("SET status = 'refused'")) {
        const [orgId, importId, reason] = params as [string, string, string];
        const target = this.store.imports.find(
          (i) => i.org_id === orgId && i.org_id === rlsOrg && i.import_id === importId,
        );
        if (target) {
          target.status = "refused";
          target.refusal_reason = reason;
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.startsWith("UPDATE public.imports") && trimmed.includes("SET status = 'failed'")) {
        const [orgId, importId, reason] = params as [string, string, string];
        const target = this.store.imports.find(
          (i) => i.org_id === orgId && i.org_id === rlsOrg && i.import_id === importId,
        );
        if (target) {
          target.status = "failed";
          target.refusal_reason = reason;
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.includes("COUNT(*) FILTER (WHERE status = 'done')")) {
        const [orgId, importId] = params as [string, string];
        const rows = this.store.importResults.filter(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.import_id === importId,
        );
        return {
          rows: [
            {
              done_rows: rows.filter((r) => r.status === "done").length,
              failed_rows: rows.filter((r) => r.status === "failed").length,
            },
          ],
          rowCount: 1,
        };
      }

      if (trimmed.startsWith("UPDATE public.imports") && trimmed.includes("SET done_rows = $3")) {
        const [orgId, importId, doneRows, failedRows] = params as [string, string, number, number];
        const target = this.store.imports.find(
          (i) => i.org_id === orgId && i.org_id === rlsOrg && i.import_id === importId,
        );
        if (target) {
          target.done_rows = doneRows;
          target.failed_rows = failedRows;
          if (target.status !== "refused") {
            target.status = doneRows + failedRows >= target.total_rows ? "completed" : "processing";
          }
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.startsWith("INSERT INTO public.import_row_results") && trimmed.includes("'failed'")) {
        const [orgId, importId, rowNum, reason, preview] = params as [
          string,
          string,
          number,
          string,
          string,
        ];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        const exists = this.store.importResults.some(
          (r) => r.org_id === orgId && r.import_id === importId && r.row_number === rowNum,
        );
        if (!exists) {
          this.store.importResults.push({
            org_id: orgId,
            import_id: importId,
            row_number: rowNum,
            status: "failed",
            order_id: null,
            error_reason: reason,
            raw_preview: preview,
          });
        }
        return { rows: [], rowCount: exists ? 0 : 1 };
      }

      if (trimmed.startsWith("INSERT INTO public.import_row_results") && trimmed.includes("'done'")) {
        const [orgId, importId, rowNum, orderId, preview] = params as [
          string,
          string,
          number,
          string,
          string,
        ];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        const exists = this.store.importResults.some(
          (r) => r.org_id === orgId && r.import_id === importId && r.row_number === rowNum,
        );
        if (!exists) {
          this.store.importResults.push({
            org_id: orgId,
            import_id: importId,
            row_number: rowNum,
            status: "done",
            order_id: orderId,
            error_reason: null,
            raw_preview: preview,
          });
        }
        return { rows: [], rowCount: exists ? 0 : 1 };
      }

      if (trimmed.includes("FROM public.import_row_results") && trimmed.includes("status = 'failed'")) {
        const [orgId, importId, limit] = params as [string, string, number];
        const rows = this.store.importResults
          .filter(
            (r) =>
              r.org_id === orgId &&
              r.org_id === rlsOrg &&
              r.import_id === importId &&
              r.status === "failed",
          )
          .sort((a, b) => a.row_number - b.row_number)
          .slice(0, limit);
        return { rows, rowCount: rows.length };
      }

      if (trimmed.includes("FROM public.customers") && trimmed.includes("LOWER(customer_email) = $2")) {
        const [orgId, email] = params as [string, string];
        const rows = this.store.customers.filter(
          (c) =>
            c.org_id === orgId &&
            c.org_id === rlsOrg &&
            c.customer_email.toLowerCase() === email.toLowerCase(),
        );
        return { rows, rowCount: rows.length };
      }

      if (trimmed.includes("FROM public.products") && trimmed.includes("LOWER(product_name) = LOWER($2)")) {
        const [orgId, name] = params as [string, string];
        const rows = this.store.products.filter(
          (p) =>
            p.org_id === orgId &&
            p.org_id === rlsOrg &&
            (p.product_name.toLowerCase() === name.toLowerCase() ||
              p.sku.toLowerCase() === name.toLowerCase()),
        );
        return { rows, rowCount: rows.length };
      }

      if (trimmed.startsWith("INSERT INTO public.orders") && trimmed.includes("import_id, import_row")) {
        const [orgId, orderId, customerId, orderDate, importId, importRow] = params as [
          string,
          string,
          string,
          string,
          string,
          number,
        ];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        const conflict = this.store.orders.some(
          (o) => o.org_id === orgId && o.import_id === importId && o.import_row === importRow,
        );
        if (conflict) {
          return { rows: [], rowCount: 0 };
        }
        this.store.orders.push({
          org_id: orgId,
          order_id: orderId,
          customer_id: customerId,
          order_date: orderDate,
          import_id: importId,
          import_row: importRow,
        });
        return { rows: [{ order_id: orderId }], rowCount: 1 };
      }

      if (trimmed.startsWith("INSERT INTO public.order_items")) {
        const [orgId, orderId, productId, price, qty] = params as [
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
          product_id: productId,
          unit_price: String(price),
          quantity: Number(qty),
        });
        return { rows: [], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockClient };
});

function createQueueRecorder() {
  const sent: ImportBatchMessage[] = [];
  const queue = {
    async sendBatch(messages: Array<{ body: ImportBatchMessage }>) {
      for (const m of messages) {
        sent.push(structuredClone(m.body));
      }
    },
  };
  return { queue, sent };
}

function makeQueueMessage<T>(body: T, id = crypto.randomUUID()): QueueMessageLike<T> & {
  acked: boolean;
  retried: boolean;
} {
  return {
    id,
    attempts: 1,
    body,
    acked: false,
    retried: false,
    ack() {
      this.acked = true;
    },
    retry() {
      this.retried = true;
    },
  };
}

async function createConnectedTestServer(
  userId: string,
  tokenOrgId: string,
  queue: { sendBatch(messages: Array<{ body: ImportBatchMessage }>): Promise<void> },
  userState: UserStateNamespaceLike,
  authDb: D1Database,
) {
  const { resolveTenantContext } = await import("../../src/tenant.js");
  let nextId = 1;

  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "step12-test", version: "1.0.0" });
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
      registerImportTools(server, resolveCtx, { queue, userState });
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

    const req = new Request("https://learn-mcp-step-12.syeda-rohab.workers.dev/mcp", {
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
    return JSON.parse(dataLine ? dataLine.slice(6) : txt) as Record<string, unknown>;
  }

  return { rpc };
}

describe("Step 12 Queues: bulk_import_orders, idempotent consumer, DLQ, runtime authority & tenant isolation", () => {
  beforeEach(resetStores);

  it("batches valid + bad rows, enforces per-(org, import, row) idempotency on duplicate delivery, and isolates status", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const { queue, sent } = createQueueRecorder();

    const alice = await createConnectedTestServer("user-alice", "org-alpha", queue, userState, authDb);
    const bob = await createConnectedTestServer("user-bob", "org-beta", queue, userState, authDb);

    // 55 rows -> splits cleanly into 2 batches (50 + 5), with 2 deliberately bad rows:
    const lines = ["customer_email,product_name,quantity,order_date"];
    for (let i = 1; i <= 53; i += 1) {
      lines.push(`ayesha@alpha.test,Alpha Notebook,${i},2026-12-01`);
    }
    lines.push("ayesha@alpha.test,Alpha Pen Set,2,2026-02-30"); // invalid calendar date (row 54)
    lines.push("unknown@other.test,Alpha Notebook,1,2026-12-05"); // missing customer (row 55)

    const queuedRes = (await alice.rpc("tools/call", {
      name: "bulk_import_orders",
      arguments: { csv: lines.join("\n") },
    })) as { result: { isError?: boolean; structuredContent: { importId: string; totalRows: number; batchesQueued: number } } };

    expect(queuedRes.result.isError).toBeUndefined();
    expect(queuedRes.result.structuredContent.totalRows).toBe(55);
    expect(queuedRes.result.structuredContent.batchesQueued).toBe(2);
    expect(sent).toHaveLength(2);
    expect(sent[0].rows).toHaveLength(IMPORT_BATCH_SIZE);
    expect(sent[1].rows).toHaveLength(5);
    expect(sent[0].envelope.orgId).toBe("org-alpha");

    const importId = queuedRes.result.structuredContent.importId;

    // Consume batches TWICE (at-least-once duplicate delivery test!):
    const m1 = makeQueueMessage(sent[0]);
    const m2 = makeQueueMessage(sent[1]);
    await handleImportQueueBatch({ queue: MAIN_IMPORT_QUEUE, messages: [m1, m2] }, { authDb });
    expect(m1.acked).toBe(true);
    expect(m2.acked).toBe(true);
    expect(sharedDb.orders).toHaveLength(53);
    expect(sharedDb.orderItems).toHaveLength(53);

    const dup1 = makeQueueMessage(sent[0]);
    const dup2 = makeQueueMessage(sent[1]);
    await handleImportQueueBatch({ queue: MAIN_IMPORT_QUEUE, messages: [dup1, dup2] }, { authDb });
    expect(sharedDb.orders).toHaveLength(53);
    expect(sharedDb.orderItems).toHaveLength(53);

    // Inspect Alice's final status:
    const statusRes = (await alice.rpc("tools/call", {
      name: "get_import_status",
      arguments: { import_id: importId },
    })) as {
      result: {
        structuredContent: {
          status: string;
          finished: boolean;
          doneRows: number;
          failedRows: number;
          failures: Array<{ rowNumber: number; reason: string }>;
        };
      };
    };
    expect(statusRes.result.structuredContent.status).toBe("completed");
    expect(statusRes.result.structuredContent.finished).toBe(true);
    expect(statusRes.result.structuredContent.doneRows).toBe(53);
    expect(statusRes.result.structuredContent.failedRows).toBe(2);
    expect(statusRes.result.structuredContent.failures[0].rowNumber).toBe(54);
    expect(statusRes.result.structuredContent.failures[1].rowNumber).toBe(55);

    // Cross-company isolation: Bob cannot read Alice's import status!
    const bobRes = (await bob.rpc("tools/call", {
      name: "get_import_status",
      arguments: { import_id: importId },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(bobRes.result.isError).toBe(true);
    expect(bobRes.result.content[0].text).toContain("Import not found");
  });

  it("refuses remaining batches when the initiating user is removed mid-import", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const { queue, sent } = createQueueRecorder();

    const alice = await createConnectedTestServer("user-alice", "org-alpha", queue, userState, authDb);
    const lines = ["customer_email,product_name,quantity,order_date"];
    for (let i = 1; i <= 52; i += 1) {
      lines.push(`ayesha@alpha.test,Alpha Notebook,1,2026-12-02`);
    }

    const queuedRes = (await alice.rpc("tools/call", {
      name: "bulk_import_orders",
      arguments: { csv: lines.join("\n") },
    })) as { result: { structuredContent: { importId: string } } };
    const importId = queuedRes.result.structuredContent.importId;
    expect(sent).toHaveLength(2);

    // Process batch 1 while Alice is active:
    await handleImportQueueBatch(
      { queue: MAIN_IMPORT_QUEUE, messages: [makeQueueMessage(sent[0])] },
      { authDb },
    );
    expect(sharedDb.orders).toHaveLength(50);

    // Remove Alice from D1 member table BEFORE batch 2 runs:
    mockMembers = mockMembers.filter((m) => m.userId !== "user-alice");

    const msg2 = makeQueueMessage(sent[1]);
    await handleImportQueueBatch(
      { queue: MAIN_IMPORT_QUEUE, messages: [msg2] },
      { authDb },
    );
    expect(msg2.acked).toBe(true);
    // Batch 2 MUST NOT write any more orders:
    expect(sharedDb.orders).toHaveLength(50);
    const imp = sharedDb.imports.find((i) => i.import_id === importId)!;
    expect(imp.status).toBe("refused");
    expect(imp.refusal_reason).toContain("no longer an active authorized member");
  });

  it("retries transient consumer errors, settles exhausted batches via DLQ, and acks malformed messages", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const { queue, sent } = createQueueRecorder();

    const bob = await createConnectedTestServer("user-bob", "org-beta", queue, userState, authDb);
    const queuedRes = (await bob.rpc("tools/call", {
      name: "bulk_import_orders",
      arguments: {
        csv: [
          "customer_email,product_name,quantity,order_date",
          "bilal@beta.test,Cold Sensor Pro,2,2026-12-08",
        ].join("\n"),
      },
    })) as { result: { structuredContent: { importId: string } } };
    const importId = queuedRes.result.structuredContent.importId;

    // 1. Malformed message is safely acked without looping:
    const badMsg = makeQueueMessage({ bogus: true });
    await handleImportQueueBatch({ queue: MAIN_IMPORT_QUEUE, messages: [badMsg] }, { authDb });
    expect(badMsg.acked).toBe(true);
    expect(badMsg.retried).toBe(false);

    // 2. Transient DB outage triggers retry:
    const transientMsg = makeQueueMessage(sent[0]);
    await handleImportQueueBatch(
      { queue: MAIN_IMPORT_QUEUE, messages: [transientMsg] },
      {
        authDb,
        onBeforeRowBatchWrite() {
          throw new Error("Simulated Neon transient timeout");
        },
      },
    );
    expect(transientMsg.retried).toBe(true);
    expect(transientMsg.acked).toBe(false);
    expect(enterpriseDb.orders).toHaveLength(0);

    // 3. After max_retries, DLQ consumer marks rows failed so import finishes instead of hanging:
    const dlqMsg = makeQueueMessage(sent[0]);
    await handleImportQueueBatch({ queue: DLQ_IMPORT_QUEUE, messages: [dlqMsg] }, { authDb });
    expect(dlqMsg.acked).toBe(true);

    const statusRes = (await bob.rpc("tools/call", {
      name: "get_import_status",
      arguments: { import_id: importId },
    })) as { result: { structuredContent: { status: string; finished: boolean; failedRows: number; failures: Array<{ reason: string }> } } };
    expect(statusRes.result.structuredContent.status).toBe("completed");
    expect(statusRes.result.structuredContent.finished).toBe(true);
    expect(statusRes.result.structuredContent.failedRows).toBe(1);
    expect(statusRes.result.structuredContent.failures[0].reason).toContain("dead-letter queue");
  });

  it("rejects invalid CSV headers/sizes, avoids org_id/user_id schema params, and validates migration 008", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const { queue } = createQueueRecorder();
    const alice = await createConnectedTestServer("user-alice", "org-alpha", queue, userState, authDb);

    const badHeader = (await alice.rpc("tools/call", {
      name: "bulk_import_orders",
      arguments: { csv: "email,product,qty\na@b.com,Item,1" },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(badHeader.result.isError).toBe(true);
    expect(badHeader.result.content[0].text).toContain("Invalid CSV header");

    const toolsRes = (await alice.rpc("tools/list")) as {
      result: { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> };
    };
    const names = toolsRes.result.tools.map((t) => t.name);
    expect(names).toContain("bulk_import_orders");
    expect(names).toContain("get_import_status");
    for (const tool of toolsRes.result.tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(props, `Tool ${tool.name} must not accept ${forbidden}`).not.toContain(forbidden);
      }
    }

    const mig008 = fs.readFileSync(
      path.join(process.cwd(), "db", "migrations", "008_bulk_imports.sql"),
      "utf8",
    );
    expect(mig008).toContain("CREATE TABLE IF NOT EXISTS public.imports");
    expect(mig008).toContain("CREATE TABLE IF NOT EXISTS public.import_row_results");
    expect(mig008).toContain("orders_org_import_row_idx");
  });
});
