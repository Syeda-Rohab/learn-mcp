import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

interface WranglerEnvConfig {
  name: string;
  vars?: Record<string, string>;
  kv_namespaces?: Array<{ binding: string; id: string }>;
  d1_databases?: Array<{ binding: string; database_name: string; database_id: string }>;
  durable_objects?: { bindings?: Array<{ name: string; class_name: string }> };
  queues?: {
    producers?: Array<{ binding: string; queue: string }>;
    consumers?: Array<{ queue: string; dead_letter_queue?: string }>;
  };
  workflows?: Array<{ name: string; binding: string; class_name: string }>;
  observability?: { enabled?: boolean };
}

interface WranglerConfig {
  name: string;
  compatibility_date: string;
  vars?: Record<string, string>;
  migrations?: Array<{ tag: string; new_sqlite_classes?: string[] }>;
  env?: {
    dev?: WranglerEnvConfig;
    staging?: WranglerEnvConfig;
    production?: WranglerEnvConfig;
  };
}

function loadWrangler(): WranglerConfig {
  const raw = fs.readFileSync(path.join(process.cwd(), "wrangler.jsonc"), "utf8");
  return JSON.parse(raw) as WranglerConfig;
}

describe("Step 18 Multi-Environment Isolation (dev / staging / production)", () => {
  it("defines distinct Worker names, auth URLs, D1, KV, Queues, and Workflows per environment with zero secrets in wrangler.jsonc", () => {
    const cfg = loadWrangler();
    const raw = JSON.stringify(cfg);

    // No raw secrets or Postgres connection strings in wrangler.jsonc
    expect(raw).not.toMatch(/postgresql:\/\//i);
    expect(raw).not.toMatch(/sk_live_|sk_test_|whsec_/);
    expect(raw).not.toContain('"BETTER_AUTH_SECRET"');
    expect(raw).not.toContain('"REQUEST_STATE_HMAC_SECRET"');

    const staging = cfg.env?.staging;
    const prod = cfg.env?.production;
    const dev = cfg.env?.dev;
    expect(dev).toBeDefined();
    expect(staging).toBeDefined();
    expect(prod).toBeDefined();

    // Separate Worker names & URLs (distinct OAuth token audiences)
    expect(dev?.name).toBe("learn-mcp-step-18-dev");
    expect(staging?.name).toBe("learn-mcp-step-18-staging");
    expect(prod?.name).toBe("learn-mcp-step-18");
    expect(staging?.vars?.BETTER_AUTH_URL).toContain("learn-mcp-step-18-staging");
    expect(prod?.vars?.BETTER_AUTH_URL).toContain("learn-mcp-step-18.syedarohaba.workers.dev");
    expect(staging?.vars?.BETTER_AUTH_URL).not.toBe(prod?.vars?.BETTER_AUTH_URL);

    // Distinct D1 auth database IDs & names
    const stagingD1 = staging?.d1_databases?.[0];
    const prodD1 = prod?.d1_databases?.[0];
    expect(stagingD1?.binding).toBe("learn_mcp_step_18_auth");
    expect(prodD1?.binding).toBe("learn_mcp_step_18_auth");
    expect(stagingD1?.database_id).not.toBe(prodD1?.database_id);
    expect(stagingD1?.database_name).not.toBe(prodD1?.database_name);

    // Distinct KV namespaces
    const stagingKv = staging?.kv_namespaces?.[0];
    const prodKv = prod?.kv_namespaces?.[0];
    expect(stagingKv?.binding).toBe("NOTES");
    expect(prodKv?.binding).toBe("NOTES");
    expect(stagingKv?.id).not.toBe(prodKv?.id);

    // Distinct Queues & DLQs (never sharing consumers across environments)
    const stagingQueues = new Set(
      (staging?.queues?.consumers ?? []).map((c) => c.queue),
    );
    const prodQueues = new Set(
      (prod?.queues?.consumers ?? []).map((c) => c.queue),
    );
    expect(stagingQueues.size).toBe(4);
    expect(prodQueues.size).toBe(4);
    for (const q of stagingQueues) {
      expect(prodQueues.has(q)).toBe(false);
    }

    // Distinct Workflows + bound Durable Objects + 100% observability
    expect(staging?.workflows?.[0]?.name).not.toBe(prod?.workflows?.[0]?.name);
    expect(staging?.durable_objects?.bindings?.[0]?.class_name).toBe("UserState");
    expect(prod?.durable_objects?.bindings?.[0]?.class_name).toBe("UserState");
    expect(staging?.observability?.enabled).toBe(true);
    expect(prod?.observability?.enabled).toBe(true);
  });
});
