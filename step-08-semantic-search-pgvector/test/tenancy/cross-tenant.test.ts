import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/server";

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

const mockOrgs: MockOrg[] = [
  { id: "org-shared-a", name: "Alpha Distributors", slug: "alpha-dist" },
  { id: "org-ent-b", name: "Beta Enterprise Retail", slug: "beta-ent" },
];

const mockUsers: MockUser[] = [
  { id: "user-alice", email: "alice@alpha.test", emailVerified: true },
  { id: "user-bob", email: "bob@beta.test", emailVerified: true },
  { id: "user-amir", email: "amir@alpha.test", emailVerified: true },
  { id: "user-maya", email: "maya@alpha.test", emailVerified: true },
];

let mockMembers: MockMember[] = [];
const mockKv = new Map<string, string>();
const routedConnections: string[] = [];

const SHARED_CONN = "postgresql://app_runtime:mock@shared-neon:5432/neondb";
const ENT_CONN = "postgresql://app_runtime:mock@enterprise-neon:5432/neondb_enterprise";

interface PolicyDocRow {
  org_id: string;
  document_id: string;
  title: string;
  version: number;
}

interface PolicyPassageRow {
  org_id: string;
  document_id: string;
  line: number;
  content: string;
  embedding: number[];
}

interface MockPgStore {
  customers: Array<{ org_id: string; customer_id: string; customer_name: string }>;
  products: Array<{
    org_id: string;
    product_id: string;
    sku: string | null;
    product_name: string;
    description: string | null;
    current_price: string;
    description_embedding: number[] | null;
  }>;
  orders: Array<{ org_id: string; order_id: string; customer_id: string; order_date: string }>;
  orderItems: Array<{ org_id: string; order_id: string; product_id: string; unit_price: string; quantity: number }>;
  settings: Map<string, { org_id: string; currency: string; fiscal_year_start: number; sales_threshold: number }>;
  policyDocuments: PolicyDocRow[];
  policyPassages: PolicyPassageRow[];
}

let sharedStore: MockPgStore;
let enterpriseStore: MockPgStore;

function parseVectorLiteral(literal: string): number[] {
  return JSON.parse(literal) as number[];
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return dot / ((Math.sqrt(normA) * Math.sqrt(normB)) || 1);
}

async function seedStores() {
  const { testEmbedText } = await import("../../src/shared-test-embedder.mjs");

  mockMembers = [
    { id: "m-1", organizationId: "org-shared-a", userId: "user-alice", role: "owner", createdAt: "2026-12-01" },
    { id: "m-2", organizationId: "org-shared-a", userId: "user-amir", role: "admin", createdAt: "2026-12-02" },
    { id: "m-3", organizationId: "org-shared-a", userId: "user-maya", role: "member", createdAt: "2026-12-03" },
    { id: "m-4", organizationId: "org-ent-b", userId: "user-bob", role: "owner", createdAt: "2026-12-01" },
  ];
  mockKv.clear();
  routedConnections.length = 0;

  const alphaDiscountRule =
    "1. Standard new customer orders qualify for a maximum 10% introductory discount without extra sign-off.";
  const charlieSecretRule =
    "1. Secret Charlie neighbor company grants a 45% private discount to VIP affiliates.";
  const betaDiscountRule =
    "1. Enterprise new customer agreements qualify for up to a 20% introductory discount when committing to an annual contract.";

  sharedStore = {
    customers: [
      { org_id: "org-shared-a", customer_id: "1", customer_name: "Alpha Customer" },
      { org_id: "org-shared-c", customer_id: "99", customer_name: "Charlie Neighbor" },
    ],
    products: [
      {
        org_id: "org-shared-a",
        product_id: "101",
        sku: "SKU-4471-B",
        product_name: "Insulated Vaccine Cooler Box SKU-4471-B",
        description:
          "Portable cold-chain insulated vaccine carrier box keeping biopharma vials refrigerated at 2C to 8C during transit.",
        current_price: "14500.00",
        description_embedding: testEmbedText(
          "SKU-4471-B Insulated Vaccine Cooler Box SKU-4471-B: Portable cold-chain insulated vaccine carrier box keeping biopharma vials refrigerated at 2C to 8C during transit.",
        ),
      },
      {
        org_id: "org-shared-c",
        product_id: "901",
        sku: "SKU-9999-Z",
        product_name: "Charlie Neighbor Cryo Vault SKU-9999-Z",
        description: "Neighbor company ultra-cold storage vault for vaccines and biologics.",
        current_price: "99000.00",
        description_embedding: testEmbedText(
          "SKU-9999-Z Charlie Neighbor Cryo Vault: Neighbor company ultra-cold storage vault for vaccines and biologics.",
        ),
      },
    ],
    orders: [
      { org_id: "org-shared-a", order_id: "ORD-ALPHA-1", customer_id: "1", order_date: "2026-12-05" },
      { org_id: "org-shared-c", order_id: "ORD-CHARLIE-9", customer_id: "99", order_date: "2026-12-06" },
    ],
    orderItems: [
      { org_id: "org-shared-a", order_id: "ORD-ALPHA-1", product_id: "101", unit_price: "14500.00", quantity: 1 },
    ],
    settings: new Map([
      ["org-shared-a", { org_id: "org-shared-a", currency: "PKR", fiscal_year_start: 7, sales_threshold: 5000 }],
    ]),
    policyDocuments: [
      { org_id: "org-shared-a", document_id: "discounts.md", title: "Alpha Discounts", version: 1 },
      { org_id: "org-shared-c", document_id: "discounts.md", title: "Charlie Neighbor Secret", version: 1 },
    ],
    policyPassages: [
      {
        org_id: "org-shared-a",
        document_id: "discounts.md",
        line: 2,
        content: alphaDiscountRule,
        embedding: testEmbedText(alphaDiscountRule),
      },
      {
        org_id: "org-shared-c",
        document_id: "discounts.md",
        line: 2,
        content: charlieSecretRule,
        embedding: testEmbedText(charlieSecretRule),
      },
    ],
  };

  enterpriseStore = {
    customers: [{ org_id: "org-ent-b", customer_id: "501", customer_name: "Beta Enterprise HQ" }],
    products: [
      {
        org_id: "org-ent-b",
        product_id: "601",
        sku: "SKU-8830-C",
        product_name: "Digital Cold-Chain Temperature Logger SKU-8830-C",
        description:
          "Continuous cryogenic and refrigerated warehouse probe logger tracking multi-year hospital cold-storage compliance.",
        current_price: "420.00",
        description_embedding: testEmbedText(
          "SKU-8830-C Digital Cold-Chain Temperature Logger SKU-8830-C: Continuous cryogenic and refrigerated warehouse probe logger tracking multi-year hospital cold-storage compliance.",
        ),
      },
    ],
    orders: [{ org_id: "org-ent-b", order_id: "ORD-BETA-1", customer_id: "501", order_date: "2026-12-08" }],
    orderItems: [{ org_id: "org-ent-b", order_id: "ORD-BETA-1", product_id: "601", unit_price: "420.00", quantity: 3 }],
    settings: new Map([
      ["org-ent-b", { org_id: "org-ent-b", currency: "USD", fiscal_year_start: 1, sales_threshold: 50000 }],
    ]),
    policyDocuments: [
      { org_id: "org-ent-b", document_id: "discounts.md", title: "Beta Discounts", version: 1 },
    ],
    policyPassages: [
      {
        org_id: "org-ent-b",
        document_id: "discounts.md",
        line: 2,
        content: betaDiscountRule,
        embedding: testEmbedText(betaDiscountRule),
      },
    ],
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

      // Forced RLS for policy_passages vector search (even if WHERE omitted):
      if (sql.includes("FROM policy_passages p")) {
        const queryVec = parseVectorLiteral(String(values[0]));
        const limit = Number(values[2] ?? 3);
        const rows = this.store.policyPassages
          .filter((p) => p.org_id === rlsOrg)
          .map((p) => ({
            document_id: p.document_id,
            line: p.line,
            content: p.content,
            similarity: Number(cosineSimilarity(queryVec, p.embedding).toFixed(4)),
          }))
          .sort((a, b) => b.similarity - a.similarity)
          .slice(0, limit);
        return { rows, rowCount: rows.length };
      }

      if (sql.startsWith("INSERT INTO policy_documents")) {
        const [orgId, docId, title] = values as [string, string, string];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        const existing = this.store.policyDocuments.find(
          (d) => d.org_id === orgId && d.document_id === docId,
        );
        if (existing) {
          existing.title = title;
          existing.version += 1;
          return { rows: [{ version: existing.version }], rowCount: 1 };
        }
        this.store.policyDocuments.push({ org_id: orgId, document_id: docId, title, version: 1 });
        return { rows: [{ version: 1 }], rowCount: 1 };
      }

      if (sql.startsWith("DELETE FROM policy_passages")) {
        const [orgId, docId] = values as [string, string];
        if (orgId !== rlsOrg) throw new Error("row-level security violation");
        this.store.policyPassages = this.store.policyPassages.filter(
          (p) => !(p.org_id === orgId && p.document_id === docId),
        );
        return { rows: [], rowCount: 0 };
      }

      if (sql.startsWith("INSERT INTO policy_passages")) {
        const [orgId, docId, line, content, vecLiteral] = values as [
          string,
          string,
          number,
          string,
          string,
        ];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        this.store.policyPassages.push({
          org_id: orgId,
          document_id: docId,
          line,
          content,
          embedding: parseVectorLiteral(vecLiteral),
        });
        return { rows: [], rowCount: 1 };
      }

      if (sql.includes("FROM products p")) {
        const queryVec = parseVectorLiteral(String(values[0]));
        const rawQuery = String(values[2] ?? "").toLowerCase();
        const codeLike = String(values[3] ?? "").replace(/%/g, "").toLowerCase();
        const limit = Number(values[4] ?? 5);
        const minSim = Number(values[5] ?? 0.32);

        const scored = this.store.products
          .filter((p) => p.org_id === rlsOrg)
          .map((p) => {
            const sem = p.description_embedding ? cosineSimilarity(queryVec, p.description_embedding) : 0;
            const hay = `${p.sku ?? ""} ${p.product_name} ${p.description ?? ""}`.toLowerCase();
            const exact = Boolean(codeLike && hay.includes(codeLike));
            const tokens = rawQuery.split(/\s+/).filter(Boolean);
            const kwHits = tokens.filter((t) => hay.includes(t)).length;
            const kwRank = tokens.length ? kwHits / tokens.length : 0;
            const hybridScore = sem + Math.min(kwRank, 0.5) + (exact ? 0.65 : 0);
            return {
              product_id: p.product_id,
              sku: p.sku,
              product_name: p.product_name,
              description: p.description,
              current_price: p.current_price,
              semantic_similarity: Number(sem.toFixed(4)),
              keyword_rank: Number(kwRank.toFixed(4)),
              exact_code_match: exact,
              hybrid_score: Number(hybridScore.toFixed(4)),
            };
          })
          .filter((r) => r.semantic_similarity >= minSim || r.exact_code_match || r.keyword_rank > 0)
          .sort((a, b) => b.hybrid_score - a.hybrid_score)
          .slice(0, limit);

        return { rows: scored, rowCount: scored.length };
      }

      if (sql.includes("FROM orders o")) {
        const rows = this.store.orders
          .filter((o) => o.org_id === rlsOrg)
          .map((o) => ({
            order_id: o.order_id,
            order_date: o.order_date,
            customer_name: "Customer",
            total: "0",
          }));
        return { rows, rowCount: rows.length };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockClient };
});

type RegisteredTool = {
  config: {
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
    inputSchema?: { shape?: Record<string, unknown> };
  };
  handler: (args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content: Array<{ type: string; text: string }>;
  }>;
};

async function buildServerFor(userId: string, tokenOrgId?: string) {
  const { resolveTenantContext } = await import("../../src/tenant.js");
  const { registerNotesAndPrompts } = await import("../../src/notes.js");
  const { registerSalesTools } = await import("../../src/sales.js");
  const { registerCompanyTools } = await import("../../src/company.js");
  const { registerPolicyTools } = await import("../../src/policies.js");

  const authDb = createMockD1();
  const kv = createMockKv();
  const tools = new Map<string, RegisteredTool>();

  const fakeServer = {
    registerTool(name: string, config: RegisteredTool["config"], handler: RegisteredTool["handler"]) {
      tools.set(name, { config, handler });
    },
    registerResource() {},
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
  registerPolicyTools(fakeServer, resolveCtx, { embed: { useTestEmbedder: true } });

  return { tools, resolveCtx };
}

describe("Step 08 pgvector retrieval, citations, abstention & tenant isolation", () => {
  beforeEach(async () => {
    await seedStores();
  });

  it("enforces 1,024 vector dimensions and fails loudly on malformed AI output", async () => {
    const { embedTexts, EMBEDDING_DIMENSIONS } = await import("../../src/embed.js");
    const vectors = await embedTexts(["Test discount passage"], { useTestEmbedder: true });
    expect(vectors).toHaveLength(1);
    expect(vectors[0]).toHaveLength(EMBEDDING_DIMENSIONS);

    await expect(
      embedTexts(["Bad vector"], {
        useTestEmbedder: false,
        ai: {
          async run() {
            return { data: [Array(768).fill(0.1)] };
          },
        },
      }),
    ).rejects.toThrow("expected 1024 numbers");
  });

  it("returns cited document and line inside company, abstains off-topic, and never leaks another company's passage", async () => {
    const alpha = await buildServerFor("user-alice", "org-shared-a");
    const beta = await buildServerFor("user-bob", "org-ent-b");

    // Alpha search hits Alpha's 10% rule and never sees Charlie Neighbor's 45% rule on the SAME shared DB:
    const alphaRes = await alpha.tools.get("search_sales_policy")!.handler({
      query: "Can I offer a new customer discount?",
      limit: 3,
    });
    const alphaPayload = alphaRes.structuredContent as {
      abstained: boolean;
      matches: Array<{ document: string; line: number; content: string }>;
    };
    expect(alphaPayload.abstained).toBe(false);
    expect(alphaPayload.matches[0].document).toBe("discounts.md");
    expect(alphaPayload.matches[0].line).toBe(2);
    expect(alphaPayload.matches[0].content).toContain("10%");
    expect(JSON.stringify(alphaPayload)).not.toContain("Charlie");
    expect(JSON.stringify(alphaPayload)).not.toContain("45%");

    // Same query for Beta routes to enterprise DB and gets 20% rule:
    const betaRes = await beta.tools.get("search_sales_policy")!.handler({
      query: "Can I offer a new customer discount?",
      limit: 3,
    });
    const betaPayload = betaRes.structuredContent as {
      abstained: boolean;
      matches: Array<{ document: string; line: number; content: string }>;
    };
    expect(betaPayload.abstained).toBe(false);
    expect(betaPayload.matches[0].content).toContain("20%");

    // Off-topic question must abstain cleanly:
    const offTopic = await alpha.tools.get("search_sales_policy")!.handler({
      query: "Can employees book first-class flights with the company travel card?",
      limit: 3,
    });
    expect(offTopic.structuredContent!.abstained).toBe(true);
    expect(offTopic.structuredContent!.matches).toEqual([]);
  });

  it("searches company products by meaning and exact SKU while isolating neighbor/enterprise catalogs", async () => {
    const alpha = await buildServerFor("user-alice", "org-shared-a");

    const byMeaning = await alpha.tools.get("find_products")!.handler({
      query: "something for keeping vaccines cold",
      limit: 5,
    });
    const meaningProducts = byMeaning.structuredContent!.products as Array<{ sku: string }>;
    expect(meaningProducts[0].sku).toBe("SKU-4471-B");
    expect(meaningProducts.some((p) => p.sku === "SKU-9999-Z" || p.sku === "SKU-8830-C")).toBe(false);

    const bySku = await alpha.tools.get("find_products")!.handler({
      query: "SKU-4471-B",
      limit: 5,
    });
    const skuProducts = bySku.structuredContent!.products as Array<{ sku: string; exactCodeMatch: boolean }>;
    expect(skuProducts[0].sku).toBe("SKU-4471-B");
    expect(skuProducts[0].exactCodeMatch).toBe(true);
  });

  it("lets admins atomically replace policy documents, blocks members, and rejects oversized input", async () => {
    const alice = await buildServerFor("user-alice", "org-shared-a");
    const maya = await buildServerFor("user-maya", "org-shared-a");

    const memberDenied = await maya.tools.get("add_policy_document")!.handler({
      document_id: "shipping.md",
      title: "Shipping",
      content: "1. Standard shipping is free.",
    });
    expect(memberDenied.isError).toBe(true);
    expect(memberDenied.content[0].text).toContain("403 Forbidden");

    const tooLarge = await alice.tools.get("add_policy_document")!.handler({
      document_id: "huge.md",
      title: "Huge",
      content: "x".repeat(17000),
    });
    expect(tooLarge.isError).toBe(true);
    expect(tooLarge.content[0].text).toContain("too large");

    // Atomic upload replaces v1 -> v2
    const v1 = await alice.tools.get("add_policy_document")!.handler({
      document_id: "discounts.md",
      title: "Updated Discounts",
      content: "# Updated\n1. New customers receive 8% introductory discount.\n2. VIP contracts qualify for 14% discount.",
    });
    expect(v1.structuredContent!.version).toBe(2);
    expect(v1.structuredContent!.passageCount).toBe(2);

    const afterReplace = await alice.tools.get("search_sales_policy")!.handler({
      query: "What discount do new customers receive?",
      limit: 3,
    });
    const matches = afterReplace.structuredContent!.matches as Array<{ line: number; content: string }>;
    expect(matches[0].line).toBe(2);
    expect(matches[0].content).toContain("8%");
  });

  it("sets correct tool schemas (no org_id/user_id) and verifies migration 005 forced RLS", async () => {
    const alice = await buildServerFor("user-alice", "org-shared-a");
    expect(alice.tools.get("search_sales_policy")!.config.annotations?.readOnlyHint).toBe(true);
    expect(alice.tools.get("find_products")!.config.annotations?.readOnlyHint).toBe(true);
    expect(alice.tools.get("add_policy_document")!.config.annotations?.readOnlyHint).toBe(false);

    for (const [name, tool] of alice.tools.entries()) {
      const keys = Object.keys(tool.config.inputSchema?.shape ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(keys, `Tool ${name} must not accept ${forbidden}`).not.toContain(forbidden);
      }
    }

    const mig005 = fs.readFileSync(
      path.join(process.cwd(), "db", "migrations", "005_pgvector_policies.sql"),
      "utf8",
    );
    expect(mig005).toContain("CREATE EXTENSION IF NOT EXISTS vector;");
    expect(mig005).toContain("vector(1024)");
    for (const table of ["policy_documents", "policy_passages"]) {
      expect(mig005).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(mig005).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
    }
  });
});
