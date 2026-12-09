import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import salesSource from "./sales.ts?raw";
import rlsMigrationSql from "../db/migrations/003_rls_and_role.sql?raw";

const BUSINESS_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
] as const;

describe("Step 06 MCP server endpoints", () => {
  it("rejects unauthenticated POST /mcp requests", async () => {
    const response = await SELF.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
      }),
    });

    expect(response.status).toBe(401);
  });

  it("serves OAuth protected resource metadata and sign-in page", async () => {
    const metadataRes = await SELF.fetch(
      "http://localhost/.well-known/oauth-protected-resource",
    );
    expect(metadataRes.status).toBe(200);
    const metadata = await metadataRes.json() as { resource?: string };
    expect(metadata.resource).toContain("/mcp");

    const signInRes = await SELF.fetch("http://localhost/sign-in");
    expect(signInRes.status).toBe(200);
    expect(await signInRes.text()).toContain("Learn MCP");
  });

  it("rejects /migrate without the migration secret", async () => {
    const response = await SELF.fetch("http://localhost/migrate", {
      method: "POST",
    });
    expect(response.status).toBe(401);
  });
});

describe("Step 06 tenant isolation & sales tool guardrails", () => {
  it("sets app.current_org_id per transaction with local=true", () => {
    expect(salesSource).toContain('await db.query("BEGIN")');
    expect(salesSource).toContain(
      "SELECT set_config('app.current_org_id', $1, true)",
    );
    expect(salesSource).toContain('await db.query("COMMIT")');
    expect(salesSource).toContain('await db.query("ROLLBACK")');
  });

  it("registers all Step 06 sales tools with annotations and recoverable errors", () => {
    expect(salesSource).toContain('"list_orders"');
    expect(salesSource).toContain('"get_sales_summary"');
    expect(salesSource).toContain('"create_order"');
    expect(salesSource).toContain("readOnlyHint: true");
    expect(salesSource).toContain("isError: true");
    expect(salesSource).toContain('"Customer not found."');
    expect(salesSource).toContain('"Product not found."');
  });

  it("includes explicit org_id scoping on every business table query", () => {
    // Query-level check: ensures business SQL still filters by org_id explicitly
    // even though forced RLS also enforces tenant isolation.
    expect(salesSource).toContain("WHERE o.org_id = $1");
    expect(salesSource).toContain("FROM customers WHERE org_id = $1");
    expect(salesSource).toContain("FROM products WHERE org_id = $1");
    expect(salesSource).toContain("c.org_id = o.org_id");
    expect(salesSource).toContain("oi.org_id = o.org_id");
    expect(salesSource).toContain("p.org_id = oi.org_id");
  });
});

describe("Step 06 RLS and runtime role migration", () => {
  it("configures app_runtime without SUPERUSER or BYPASSRLS and revokes TRUNCATE", () => {
    expect(rlsMigrationSql).toContain("NOSUPERUSER");
    expect(rlsMigrationSql).toContain("NOBYPASSRLS");
    expect(rlsMigrationSql).toContain("REVOKE TRUNCATE");
  });

  it("enables and forces RLS with USING and WITH CHECK on all five tables", () => {
    for (const table of BUSINESS_TABLES) {
      expect(rlsMigrationSql).toContain(
        `ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`,
      );
      expect(rlsMigrationSql).toContain(
        `ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`,
      );
      expect(rlsMigrationSql).toContain(
        `CREATE POLICY tenant_${table} ON public.${table}`,
      );
    }

    const settingMatches = rlsMigrationSql.match(
      /org_id = current_setting\('app\.current_org_id', true\)/g,
    );
    // 5 tables x (USING + WITH CHECK) = 10 clauses
    expect(settingMatches?.length).toBe(10);
  });
});
