import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import type { UserStateNamespaceLike } from "../../src/rateLimit";
import {
  registerReportTools,
  runSalesReportWorkflow,
  SALES_PAGE_SIZE,
  type ApprovalEventPayload,
  type ReportSummary,
  type SalesReportWorkflowParams,
  type WorkflowBindingLike,
  type WorkflowStepRunner,
} from "../../src/reports";
import { registerTaskExtensionAndTools } from "../../src/tasks";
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

interface ReportRow {
  org_id: string;
  report_id: string;
  run_id: string;
  user_id: string;
  year: number;
  end_year: number;
  status: string;
  current_step: string;
  progress_percent: number;
  status_message: string | null;
  input_request_json: Record<string, unknown> | null;
  idempotency_key: string | null;
  total_orders: number;
  total_units: number;
  total_revenue: number;
  summary_json: ReportSummary | null;
  approved_by_user_id: string | null;
  published_at: string | null;
  error_reason: string | null;
  refusal_reason: string | null;
  cancellation_reason: string | null;
  created_at: string;
  updated_at: string;
}

interface OrderRow {
  org_id: string;
  order_id: string;
  customer_id: string;
  order_date: string;
}

interface OrderItemRow {
  org_id: string;
  order_item_id: number;
  order_id: string;
  product_id: string;
  unit_price: string;
  quantity: number;
}

interface DbStore {
  customers: Array<{ org_id: string; customer_id: string; customer_name: string }>;
  products: Array<{ org_id: string; product_id: string; product_name: string }>;
  orders: OrderRow[];
  orderItems: OrderItemRow[];
  reports: ReportRow[];
}

let sharedDb: DbStore;
let enterpriseDb: DbStore;

function resetStores() {
  mockMembers = [
    { id: "m-1", organizationId: "org-alpha", userId: "user-alice", role: "owner", createdAt: "2026-12-01" },
    { id: "m-2", organizationId: "org-alpha", userId: "user-maya", role: "member", createdAt: "2026-12-02" },
    { id: "m-3", organizationId: "org-alpha", userId: "user-charlie", role: "admin", createdAt: "2026-12-03" },
    { id: "m-4", organizationId: "org-beta", userId: "user-bob", role: "owner", createdAt: "2026-12-01" },
  ];

  // Seed 55 orders in org-alpha (> SALES_PAGE_SIZE = 50) to verify multi-page pagination:
  const alphaOrders: OrderRow[] = [];
  const alphaItems: OrderItemRow[] = [];
  for (let i = 1; i <= 55; i += 1) {
    const orderId = `ord-${String(i).padStart(3, "0")}`;
    const month = i <= 30 ? "2026-11-10" : "2026-12-05";
    alphaOrders.push({
      org_id: "org-alpha",
      order_id: orderId,
      customer_id: "1",
      order_date: month,
    });
    alphaItems.push({
      org_id: "org-alpha",
      order_item_id: i,
      order_id: orderId,
      product_id: i % 2 === 0 ? "10" : "11",
      unit_price: i % 2 === 0 ? "250.00" : "100.00",
      quantity: 2,
    });
  }

  sharedDb = {
    customers: [{ org_id: "org-alpha", customer_id: "1", customer_name: "Ayesha Alpha" }],
    products: [
      { org_id: "org-alpha", product_id: "10", product_name: "Alpha Notebook" },
      { org_id: "org-alpha", product_id: "11", product_name: "Alpha Pen Set" },
    ],
    orders: alphaOrders,
    orderItems: alphaItems,
    reports: [],
  };

  enterpriseDb = {
    customers: [{ org_id: "org-beta", customer_id: "2", customer_name: "Bilal Beta" }],
    products: [{ org_id: "org-beta", product_id: "20", product_name: "Cold Sensor Pro" }],
    orders: [
      { org_id: "org-beta", order_id: "ent-001", customer_id: "2", order_date: "2026-12-09" },
    ],
    orderItems: [
      {
        org_id: "org-beta",
        order_item_id: 1,
        order_id: "ent-001",
        product_id: "20",
        unit_price: "12000.00",
        quantity: 3,
      },
    ],
    reports: [],
  };
}

function createMockUserStateNamespace(): UserStateNamespaceLike {
  const objects = new Map<string, { core: UserStateCore; queue: Promise<unknown> }>();

  function getOrCreate(name: string) {
    let entry = objects.get(name);
    if (!entry) {
      const map = new Map<string, unknown>();
      entry = { queue: Promise.resolve(), core: null as unknown as UserStateCore };
      entry.core = new UserStateCore({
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
        async setAlarm() {},
        async deleteAlarm() {},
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
      return { toString: () => name, name } as unknown as DurableObjectId;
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

class MockDurableWorkflowEngine {
  readonly stepCache = new Map<string, Map<string, unknown>>();
  readonly stepExecutions = new Map<string, string[]>();
  readonly paramsByRun = new Map<string, SalesReportWorkflowParams>();
  readonly pendingWaiters = new Map<
    string,
    { type: string; resolve: (ev: { payload: unknown }) => void; reject: (err: Error) => void }
  >();
  readonly bufferedEvents = new Map<string, Array<{ type: string; payload: unknown }>>();
  readonly terminatedRuns = new Set<string>();
  readonly runPromises = new Map<string, Promise<unknown>>();
  readonly runStates = new Map<string, { status: string; output?: unknown; error?: string }>();

  createBinding(
    authDb: D1Database,
    opts?: { hookOnStep?: (stepName: string, attempt: number) => void },
  ): WorkflowBindingLike {
    const self = this;

    function deliverEvent(runId: string, eventType: string, payload: unknown) {
      if (self.terminatedRuns.has(runId)) {
        throw new Error(`Workflow instance ${runId} is terminated.`);
      }
      const waiter = self.pendingWaiters.get(runId);
      if (waiter && waiter.type === eventType) {
        self.pendingWaiters.delete(runId);
        waiter.resolve({ payload });
      } else {
        const list = self.bufferedEvents.get(runId) ?? [];
        list.push({ type: eventType, payload });
        self.bufferedEvents.set(runId, list);
      }
    }

    async function terminateInstance(runId: string) {
      self.terminatedRuns.add(runId);
      self.runStates.set(runId, { status: "terminated" });
      const waiter = self.pendingWaiters.get(runId);
      if (waiter) {
        self.pendingWaiters.delete(runId);
        waiter.reject(new Error("Workflow instance terminated by cancel request."));
      }
    }

    function makeRunner(runId: string): WorkflowStepRunner {
      const cache = self.stepCache.get(runId) ?? new Map<string, unknown>();
      self.stepCache.set(runId, cache);
      const counts = new Map<string, number>();

      return {
        async do<T>(name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
          if (self.terminatedRuns.has(runId)) {
            throw new Error("Workflow terminated.");
          }
          if (cache.has(name)) {
            return structuredClone(cache.get(name) as T);
          }
          const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<T>) : maybeCb!;
          const maxAttempts =
            typeof configOrCb === "object" &&
            configOrCb !== null &&
            "retries" in configOrCb &&
            typeof (configOrCb as { retries?: { limit?: number } }).retries?.limit === "number"
              ? (configOrCb as { retries: { limit: number } }).retries.limit + 1
              : 1;

          let lastErr: unknown;
          for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
            if (self.terminatedRuns.has(runId)) {
              throw new Error("Workflow terminated.");
            }
            counts.set(name, (counts.get(name) ?? 0) + 1);
            const execLog = self.stepExecutions.get(runId) ?? [];
            execLog.push(name);
            self.stepExecutions.set(runId, execLog);
            try {
              opts?.hookOnStep?.(name, attempt);
              const val = await cb();
              cache.set(name, structuredClone(val));
              return val;
            } catch (err) {
              lastErr = err;
            }
          }
          throw lastErr;
        },
        async sleep(name: string) {
          cache.set(`sleep:${name}`, true);
        },
        async waitForEvent<T>(name: string, options: { type: string }) {
          if (self.terminatedRuns.has(runId)) {
            throw new Error("Workflow terminated.");
          }
          const cacheKey = `event:${name}`;
          if (cache.has(cacheKey)) {
            return { payload: structuredClone(cache.get(cacheKey) as T) };
          }
          const bufferedList = self.bufferedEvents.get(runId) ?? [];
          const matchIdx = bufferedList.findIndex((e) => e.type === options.type);
          if (matchIdx !== -1) {
            const [matched] = bufferedList.splice(matchIdx, 1);
            cache.set(cacheKey, structuredClone(matched.payload));
            return { payload: matched.payload as T };
          }
          self.runStates.set(runId, { status: "waiting" });
          const payload = await new Promise<unknown>((resolve, reject) => {
            self.pendingWaiters.set(runId, {
              type: options.type,
              resolve: (ev) => resolve(ev.payload),
              reject,
            });
          });
          cache.set(cacheKey, structuredClone(payload));
          return { payload: payload as T };
        },
      };
    }

    function launchRun(runId: string, params: SalesReportWorkflowParams) {
      self.runStates.set(runId, { status: "running" });
      const p = runSalesReportWorkflow(params, makeRunner(runId), { authDb })
        .then((out) => {
          if (!self.terminatedRuns.has(runId)) {
            self.runStates.set(runId, { status: "complete", output: out });
          }
          return out;
        })
        .catch((err) => {
          if (!self.terminatedRuns.has(runId)) {
            self.runStates.set(runId, {
              status: "errored",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        });
      self.runPromises.set(runId, p);
      return p;
    }

    return {
      async create(options) {
        const id = options.id ?? crypto.randomUUID();
        self.paramsByRun.set(id, structuredClone(options.params));
        launchRun(id, options.params);
        return {
          id,
          status: async () => self.runStates.get(id) ?? { status: "unknown" },
          sendEvent: async ({ type, payload }) => deliverEvent(id, type, payload),
          terminate: async () => terminateInstance(id),
        };
      },
      async get(id) {
        return {
          id,
          status: async () => self.runStates.get(id) ?? { status: "unknown" },
          sendEvent: async ({ type, payload }) => deliverEvent(id, type, payload),
          terminate: async () => terminateInstance(id),
        };
      },
    };
  }

  replayAfterRedeploy(runId: string, authDb: D1Database) {
    const params = this.paramsByRun.get(runId)!;
    const binding = this.createBinding(authDb);
    // Simulate Worker redeploy restarting the runner from persisted stepCache:
    const cache = this.stepCache.get(runId)!;
    const runner: WorkflowStepRunner = {
      async do<T>(name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
        if (cache.has(name)) {
          return structuredClone(cache.get(name) as T);
        }
        const cb = typeof configOrCb === "function" ? (configOrCb as () => Promise<T>) : maybeCb!;
        const execLog = this.stepExecutions?.get?.(runId);
        void execLog;
        const val = await cb();
        cache.set(name, structuredClone(val));
        return val;
      },
      async sleep() {},
      async waitForEvent<T>(name: string) {
        const cached = cache.get(`event:${name}`) as T;
        return { payload: structuredClone(cached) };
      },
    } as WorkflowStepRunner & { stepExecutions?: typeof this.stepExecutions };

    void binding;
    const execs = this.stepExecutions.get(runId)!;
    const wrappedRunner: WorkflowStepRunner = {
      async do<T>(name: string, configOrCb: unknown, maybeCb?: () => Promise<T>): Promise<T> {
        if (cache.has(name)) {
          return structuredClone(cache.get(name) as T);
        }
        execs.push(`replayed:${name}`);
        return runner.do(name, configOrCb, maybeCb);
      },
      sleep: runner.sleep,
      waitForEvent: runner.waitForEvent,
    };
    return runSalesReportWorkflow(params, wrappedRunner, { authDb });
  }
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
  WorkflowEntrypoint: class MockWorkflowEntrypoint {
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

      if (trimmed.startsWith("INSERT INTO public.reports") && trimmed.includes("idempotency_key") && trimmed.includes("RETURNING")) {
        const [
          orgId,
          reportId,
          userId,
          year,
          endYear,
          status,
          currentStep,
          progressPercent,
          statusMessage,
          inputRequestRaw,
          idempotencyKey,
        ] = params as [
          string,
          string,
          string,
          number,
          number,
          string,
          string,
          number,
          string,
          string | null,
          string | null,
        ];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        if (
          idempotencyKey &&
          this.store.reports.some((r) => r.org_id === orgId && r.idempotency_key === idempotencyKey)
        ) {
          return { rows: [], rowCount: 0 };
        }
        const nowIso = new Date().toISOString();
        const row: ReportRow = {
          org_id: orgId,
          report_id: reportId,
          run_id: reportId,
          user_id: userId,
          year: Number(year),
          end_year: Number(endYear),
          status,
          current_step: currentStep,
          progress_percent: Number(progressPercent),
          status_message: statusMessage,
          input_request_json: inputRequestRaw ? (JSON.parse(inputRequestRaw) as Record<string, unknown>) : null,
          idempotency_key: idempotencyKey,
          total_orders: 0,
          total_units: 0,
          total_revenue: 0,
          summary_json: null,
          approved_by_user_id: null,
          published_at: null,
          error_reason: null,
          refusal_reason: null,
          cancellation_reason: null,
          created_at: nowIso,
          updated_at: nowIso,
        };
        this.store.reports.push(row);
        return { rows: [row], rowCount: 1 };
      }

      if (trimmed.startsWith("INSERT INTO public.reports") && trimmed.includes("'running'")) {
        const [orgId, reportId, userId, year] = params as [string, string, string, number];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        const nowIso = "2026-12-10T16:15:00Z";
        this.store.reports.push({
          org_id: orgId,
          report_id: reportId,
          run_id: reportId,
          user_id: userId,
          year: Number(year),
          end_year: Number(year),
          status: "running",
          current_step: "queued",
          progress_percent: 5,
          status_message: "Report workflow queued.",
          input_request_json: null,
          idempotency_key: null,
          total_orders: 0,
          total_units: 0,
          total_revenue: 0,
          summary_json: null,
          approved_by_user_id: null,
          published_at: null,
          error_reason: null,
          refusal_reason: null,
          cancellation_reason: null,
          created_at: nowIso,
          updated_at: nowIso,
        });
        return { rows: [], rowCount: 1 };
      }

      if (trimmed.startsWith("SELECT status FROM public.reports")) {
        const [orgId, reportId] = params as [string, string];
        const target = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId,
        );
        return { rows: target ? [{ status: target.status }] : [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.includes("FROM public.reports") && trimmed.includes("idempotency_key = $2")) {
        const [orgId, key] = params as [string, string];
        const rows = this.store.reports.filter(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.idempotency_key === key,
        );
        return { rows, rowCount: rows.length };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET status = 'input_required'")) {
        const [orgId, reportId, msg, reqRaw] = params as [string, string, string, string];
        const target = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId && r.status !== "cancelled" && r.status !== "published",
        );
        if (target) {
          target.status = "input_required";
          target.current_step = "input_required";
          target.progress_percent = 15;
          target.status_message = msg;
          target.input_request_json = JSON.parse(reqRaw) as Record<string, unknown>;
          target.updated_at = new Date().toISOString();
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET status = 'running'")) {
        const [orgId, reportId] = params as [string, string];
        const target = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId && r.status !== "cancelled" && r.status !== "published",
        );
        if (target) {
          target.status = "running";
          target.current_step = "confirmed";
          target.progress_percent = 25;
          target.status_message = "Multi-year report confirmed; scanning sales orders.";
          target.input_request_json = null;
          target.updated_at = new Date().toISOString();
        }
        return { rows: target ? [target] : [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET status = 'cancelled'")) {
        const [orgId, reportId, reason] = params as [string, string, string, string];
        const target = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId && r.status !== "published",
        );
        if (target) {
          target.status = "cancelled";
          target.current_step = "cancelled";
          target.progress_percent = 100;
          target.status_message = reason;
          target.cancellation_reason = reason;
          target.input_request_json = null;
          target.updated_at = new Date().toISOString();
        }
        return { rows: target ? [target] : [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET approved_by_user_id")) {
        const [orgId, reportId, approverId] = params as [string, string, string, string];
        const target = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId,
        );
        if (target) {
          target.approved_by_user_id = target.approved_by_user_id ?? approverId;
          target.status_message = "Approval sent; publishing report.";
          target.progress_percent = Math.max(target.progress_percent, 90);
          target.updated_at = new Date().toISOString();
        }
        return { rows: target ? [target] : [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET current_step = 'compute-report-summary'")) {
        const [orgId, reportId] = params as [string, string];
        const target = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId && r.status !== "cancelled" && r.status !== "published",
        );
        if (target) {
          target.current_step = "compute-report-summary";
          target.progress_percent = 70;
          target.status_message = "Computing sales summary rollups.";
          target.updated_at = new Date().toISOString();
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET current_step = $3")) {
        const [orgId, reportId, stepName, progress, msg] = params as [
          string,
          string,
          string,
          number | undefined,
          string | undefined,
        ];
        const target = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId && r.status !== "cancelled" && r.status !== "published",
        );
        if (target) {
          target.current_step = stepName;
          if (typeof progress === "number") {
            target.progress_percent = Math.max(target.progress_percent, progress);
          }
          if (typeof msg === "string") {
            target.status_message = msg;
          }
          target.updated_at = new Date().toISOString();
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.includes("SELECT COUNT(*)::int AS cnt") && trimmed.includes("FROM public.orders")) {
        const [orgId, startDate, endDate] = params as [string, string, string];
        const cnt = this.store.orders.filter(
          (o) =>
            o.org_id === orgId &&
            o.org_id === rlsOrg &&
            o.order_date >= startDate &&
            o.order_date <= endDate,
        ).length;
        return { rows: [{ cnt }], rowCount: 1 };
      }

      if (trimmed.includes("FROM public.orders o") && trimmed.includes("o.order_id > $4")) {
        const [orgId, startDate, endDate, cursor, limit] = params as [
          string,
          string,
          string,
          string,
          number,
        ];
        const rows = this.store.orders
          .filter(
            (o) =>
              o.org_id === orgId &&
              o.org_id === rlsOrg &&
              o.order_date >= startDate &&
              o.order_date <= endDate &&
              o.order_id > cursor,
          )
          .sort((a, b) => a.order_id.localeCompare(b.order_id))
          .slice(0, limit)
          .map((o) => ({ order_id: o.order_id }));
        return { rows, rowCount: rows.length };
      }

      if (trimmed.includes("ANY($2::text[])")) {
        const [orgId, ids] = params as [string, string[]];
        const idSet = new Set(ids);
        const rows: Array<{
          order_id: string;
          month: string;
          customer_name: string;
          product_name: string;
          quantity: number;
          revenue: number;
        }> = [];
        for (const o of this.store.orders) {
          if (o.org_id !== orgId || o.org_id !== rlsOrg || !idSet.has(o.order_id)) continue;
          const cust = this.store.customers.find((c) => c.customer_id === o.customer_id)!;
          for (const oi of this.store.orderItems.filter((i) => i.order_id === o.order_id)) {
            const prod = this.store.products.find((p) => p.product_id === oi.product_id)!;
            rows.push({
              order_id: o.order_id,
              month: o.order_date.slice(0, 7),
              customer_name: cust.customer_name,
              product_name: prod.product_name,
              quantity: oi.quantity,
              revenue: oi.quantity * Number(oi.unit_price),
            });
          }
        }
        return { rows, rowCount: rows.length };
      }

      if (trimmed.startsWith("INSERT INTO public.reports") && trimmed.includes("'awaiting_approval'")) {
        const [orgId, reportId, userId, year, endYear, totalOrders, totalUnits, totalRevenue, summaryRaw] =
          params as [string, string, string, number, number, number, number, number, string];
        if (orgId !== rlsOrg) throw new Error("new row violates row-level security policy");
        const existing = this.store.reports.find(
          (r) => r.org_id === orgId && r.report_id === reportId,
        );
        const summary = JSON.parse(summaryRaw) as ReportSummary;
        if (existing) {
          if (existing.status !== "cancelled") {
            existing.status = "awaiting_approval";
            existing.current_step = "awaiting-approval";
            existing.progress_percent = 80;
            existing.status_message = "Compiled draft ready; awaiting admin approval.";
          }
          existing.total_orders = Number(totalOrders);
          existing.total_units = Number(totalUnits);
          existing.total_revenue = Number(totalRevenue);
          existing.summary_json = summary;
          existing.updated_at = new Date().toISOString();
        } else {
          const nowIso = "2026-12-10T16:15:00Z";
          this.store.reports.push({
            org_id: orgId,
            report_id: reportId,
            run_id: reportId,
            user_id: userId,
            year: Number(year),
            end_year: Number(endYear),
            status: "awaiting_approval",
            current_step: "awaiting-approval",
            progress_percent: 80,
            status_message: "Compiled draft ready; awaiting admin approval.",
            input_request_json: null,
            idempotency_key: null,
            total_orders: Number(totalOrders),
            total_units: Number(totalUnits),
            total_revenue: Number(totalRevenue),
            summary_json: summary,
            approved_by_user_id: null,
            published_at: null,
            error_reason: null,
            refusal_reason: null,
            cancellation_reason: null,
            created_at: nowIso,
            updated_at: nowIso,
          });
        }
        return { rows: [], rowCount: 1 };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET status = 'published'")) {
        const [orgId, reportId, approverId] = params as [string, string, string, string];
        const target = this.store.reports.find(
          (r) =>
            r.org_id === orgId &&
            r.org_id === rlsOrg &&
            r.report_id === reportId &&
            r.status !== "cancelled" &&
            r.status !== "refused",
        );
        if (target) {
          target.status = "published";
          target.current_step = "published";
          target.progress_percent = 100;
          target.status_message = "Sales report published.";
          target.approved_by_user_id = approverId;
          target.published_at = target.published_at ?? "2026-12-10T16:16:00Z";
          return { rows: [{ status: "published" }], rowCount: 1 };
        }
        const existing = this.store.reports.find(
          (r) => r.org_id === orgId && r.org_id === rlsOrg && r.report_id === reportId,
        );
        return { rows: existing ? [{ status: existing.status }] : [], rowCount: 0 };
      }

      if (trimmed.startsWith("UPDATE public.reports") && trimmed.includes("SET status = 'refused'")) {
        const [orgId, reportId, reason] = params as [string, string, string];
        const target = this.store.reports.find(
          (r) =>
            r.org_id === orgId &&
            r.org_id === rlsOrg &&
            r.report_id === reportId &&
            r.status !== "cancelled" &&
            r.status !== "published",
        );
        if (target) {
          target.status = "refused";
          target.current_step = "refused";
          target.progress_percent = 100;
          target.status_message = reason;
          target.refusal_reason = reason;
        }
        return { rows: [], rowCount: target ? 1 : 0 };
      }

      if (trimmed.includes("FROM public.reports") && trimmed.includes("report_id = $2 OR run_id = $2")) {
        const [orgId, lookup] = params as [string, string];
        const rows = this.store.reports.filter(
          (r) =>
            r.org_id === orgId &&
            r.org_id === rlsOrg &&
            (r.report_id === lookup || r.run_id === lookup),
        );
        return { rows, rowCount: rows.length };
      }

      return { rows: [], rowCount: 0 };
    }
  }
  return { Client: MockClient };
});

async function createConnectedTestServer(
  userId: string,
  tokenOrgId: string,
  workflow: WorkflowBindingLike,
  userState: UserStateNamespaceLike,
  authDb: D1Database,
) {
  const { resolveTenantContext } = await import("../../src/tenant.js");
  let nextId = 1;

  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "step14-test", version: "1.0.0" });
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
      registerReportTools(server, resolveCtx, { workflow, userState });
      registerTaskExtensionAndTools(server, resolveCtx, { workflow, userState, authDb });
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
    } else if (typeof params.uri === "string") {
      headers["Mcp-Name"] = params.uri;
    } else if (typeof params.taskId === "string") {
      headers["Mcp-Name"] = params.taskId;
    }

    const req = new Request("https://learn-mcp-step-15.syeda-rohab.workers.dev/mcp", {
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

async function waitForEngineWaiter(engine: MockDurableWorkflowEngine, runId: string) {
  for (let i = 0; i < 40; i += 1) {
    if (engine.pendingWaiters.has(runId)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for Workflow run ${runId} to pause at waitForEvent`);
}

describe("Step 13 Cloudflare Workflows (durable paged report, approval event, runtime authority & tenant isolation)", () => {
  beforeEach(resetStores);

  it("paginates 55 orders in pages, retries transient step errors idempotently, pauses for admin approval, and replays cached steps cleanly", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const engine = new MockDurableWorkflowEngine();
    let saveAttempts = 0;
    const workflow = engine.createBinding(authDb, {
      hookOnStep(stepName) {
        if (stepName === "save-draft-report") {
          saveAttempts += 1;
          if (saveAttempts === 1) {
            throw new Error("Simulated transient Neon error on save-draft-report");
          }
        }
      },
    });

    const alice = await createConnectedTestServer("user-alice", "org-alpha", workflow, userState, authDb);
    const maya = await createConnectedTestServer("user-maya", "org-alpha", workflow, userState, authDb);
    const bob = await createConnectedTestServer("user-bob", "org-beta", workflow, userState, authDb);

    // 1. Start durable workflow -> returns immediately while running asynchronously:
    const started = (await alice.rpc("tools/call", {
      name: "start_sales_report",
      arguments: { year: 2026 },
    })) as { result: { structuredContent: { reportId: string; status: string } } };

    const reportId = started.result.structuredContent.reportId;
    expect(started.result.structuredContent.status).toBe("running");

    await waitForEngineWaiter(engine, reportId);
    expect(saveAttempts).toBe(2); // Failed once, retried idempotently, single report row saved!
    expect(sharedDb.reports).toHaveLength(1);

    // 2. Concise status shows awaiting_approval + 55 paged orders across 2 pages:
    const midStatus = (await alice.rpc("tools/call", {
      name: "get_report_status",
      arguments: { report_id: reportId },
    })) as {
      result: {
        structuredContent: {
          status: string;
          totalOrders: number;
          summary: ReportSummary;
        };
      };
    };
    expect(midStatus.result.structuredContent.status).toBe("awaiting_approval");
    expect(midStatus.result.structuredContent.totalOrders).toBe(55);
    expect(midStatus.result.structuredContent.summary.byMonth).toHaveLength(2);
    expect(SALES_PAGE_SIZE).toBe(50);
    expect(engine.stepExecutions.get(reportId)).toContain("fetch-sales-page-1");
    expect(engine.stepExecutions.get(reportId)).toContain("fetch-sales-page-2");

    // 3. Cross-tenant & non-admin checks:
    const bobStatus = (await bob.rpc("tools/call", {
      name: "get_report_status",
      arguments: { report_id: reportId },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(bobStatus.result.isError).toBe(true);
    expect(bobStatus.result.content[0].text).toContain("Report not found");

    const bobApprove = (await bob.rpc("tools/call", {
      name: "approve_report",
      arguments: { report_id: reportId },
    })) as { result: { isError?: boolean } };
    expect(bobApprove.result.isError).toBe(true);

    const mayaApprove = (await maya.rpc("tools/call", {
      name: "approve_report",
      arguments: { report_id: reportId },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(mayaApprove.result.isError).toBe(true);
    expect(mayaApprove.result.content[0].text).toContain("403 Forbidden");

    // 4. Admin approves -> workflow wakes from waitForEvent and publishes:
    const approved = (await alice.rpc("tools/call", {
      name: "approve_report",
      arguments: { report_id: reportId },
    })) as { result: { isError?: boolean; structuredContent: { approvalEventSent: boolean } } };
    expect(approved.result.isError).toBeUndefined();
    expect(approved.result.structuredContent.approvalEventSent).toBe(true);

    await engine.runPromises.get(reportId);

    const doneStatus = (await alice.rpc("tools/call", {
      name: "get_report_status",
      arguments: { report_id: reportId },
    })) as {
      result: {
        structuredContent: {
          status: string;
          publishedAt: string | null;
          approvedByUserId: string | null;
        };
      };
    };
    expect(doneStatus.result.structuredContent.status).toBe("published");
    expect(doneStatus.result.structuredContent.publishedAt).toBeTruthy();
    expect(doneStatus.result.structuredContent.approvedByUserId).toBe("user-alice");

    // 5. Durable replay after simulated Worker redeploy skips already-completed steps:
    const beforeReplayCount = engine.stepExecutions.get(reportId)!.length;
    await engine.replayAfterRedeploy(reportId, authDb);
    expect(engine.stepExecutions.get(reportId)!.length).toBe(beforeReplayCount);
  });

  it("refuses publish when approver is demoted between approval and publish", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const engine = new MockDurableWorkflowEngine();
    let demotedHookRan = false;

    const workflow = engine.createBinding(authDb, {
      hookOnStep(stepName) {
        if (stepName === "publish-report" && !demotedHookRan) {
          demotedHookRan = true;
          // Simulate approver Charlie being demoted from admin -> member right before publish runs:
          const charlie = mockMembers.find((m) => m.userId === "user-charlie")!;
          charlie.role = "member";
        }
      },
    });

    const alice = await createConnectedTestServer("user-alice", "org-alpha", workflow, userState, authDb);
    const charlie = await createConnectedTestServer("user-charlie", "org-alpha", workflow, userState, authDb);

    const started = (await alice.rpc("tools/call", {
      name: "start_sales_report",
      arguments: { year: 2026 },
    })) as { result: { structuredContent: { reportId: string } } };
    const reportId = started.result.structuredContent.reportId;

    await waitForEngineWaiter(engine, reportId);
    await charlie.rpc("tools/call", {
      name: "approve_report",
      arguments: { report_id: reportId },
    });
    await engine.runPromises.get(reportId);

    const statusRes = (await alice.rpc("tools/call", {
      name: "get_report_status",
      arguments: { report_id: reportId },
    })) as {
      result: {
        structuredContent: {
          status: string;
          publishedAt: string | null;
          refusalReason: string | null;
        };
      };
    };
    expect(statusRes.result.structuredContent.status).toBe("refused");
    expect(statusRes.result.structuredContent.publishedAt).toBeNull();
    expect(statusRes.result.structuredContent.refusalReason).toContain("no longer holds an admin");
  });

  it("exposes report tools cleanly without org_id/user_id params and enforces RLS in migration 009", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const engine = new MockDurableWorkflowEngine();
    const workflow = engine.createBinding(authDb);

    const bob = await createConnectedTestServer("user-bob", "org-beta", workflow, userState, authDb);
    const toolsRes = (await bob.rpc("tools/list")) as {
      result: { tools: Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }> };
    };
    const names = toolsRes.result.tools.map((t) => t.name);
    for (const required of ["start_sales_report", "get_report_status", "approve_report"]) {
      expect(names).toContain(required);
    }

    for (const tool of toolsRes.result.tools) {
      const props = Object.keys(tool.inputSchema?.properties ?? {});
      for (const forbidden of ["org_id", "orgId", "user_id", "userId"]) {
        expect(props, `Tool ${tool.name} must not accept ${forbidden}`).not.toContain(forbidden);
      }
    }

    const mig009 = fs.readFileSync(
      path.join(process.cwd(), "db", "migrations", "009_sales_reports.sql"),
      "utf8",
    );
    expect(mig009).toContain("CREATE TABLE IF NOT EXISTS public.reports");
    expect(mig009).toContain("FORCE ROW LEVEL SECURITY");
  });
});

describe("Step 14 MCP Tasks over Cloudflare Workflows (tasks/*, input_required, cancel, D1 re-check & TaskStatus widget)", () => {
  beforeEach(resetStores);

  it("maps generate_sales_report to a Workflow run, exposes TaskStatus widget, tracks progress via tasks/get, and completes via admin approval", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const engine = new MockDurableWorkflowEngine();
    const workflow = engine.createBinding(authDb);

    const alice = await createConnectedTestServer("user-alice", "org-alpha", workflow, userState, authDb);
    const bob = await createConnectedTestServer("user-bob", "org-beta", workflow, userState, authDb);

    // 1. Verify TaskStatus MCP App resource & generate_sales_report metadata
    const resourcesRes = (await alice.rpc("resources/list")) as {
      result: { resources: Array<{ uri: string; mimeType?: string }> };
    };
    expect(
      resourcesRes.result.resources.some((r) => r.uri === "ui://stockroom/task-status.html"),
    ).toBe(true);

    const widgetRead = (await alice.rpc("resources/read", {
      uri: "ui://stockroom/task-status.html",
    })) as { result: { contents: Array<{ uri: string; text?: string }> } };
    expect(widgetRead.result.contents[0].text).toContain("Stockroom Task Status");

    const toolsList = (await alice.rpc("tools/list")) as {
      result: {
        tools: Array<{
          name: string;
          _meta?: { ui?: { resourceUri?: string } };
          execution?: { taskSupport?: string };
        }>;
      };
    };
    const genTool = toolsList.result.tools.find((t) => t.name === "generate_sales_report");
    expect(genTool?._meta?.ui?.resourceUri).toBe("ui://stockroom/task-status.html");

    // 2. Launch single-year task -> maps 1:1 to Workflow runId
    const started = (await alice.rpc("tools/call", {
      name: "generate_sales_report",
      arguments: { start_year: 2026 },
    })) as {
      result: {
        _meta?: Record<string, unknown>;
        structuredContent: {
          task: { taskId: string; status: string };
          reportId: string;
          runId: string;
        };
      };
    };
    const taskId = started.result.structuredContent.task.taskId;
    expect(taskId).toBe(started.result.structuredContent.reportId);
    expect(taskId).toBe(started.result.structuredContent.runId);
    expect(started.result._meta?.["io.modelcontextprotocol/related-task"]).toEqual({ taskId });

    await waitForEngineWaiter(engine, taskId);

    // 3. tasks/get reflects compiled draft & input_required (awaiting_approval)
    const polled = (await alice.rpc("tasks/get", { taskId })) as {
      result: {
        taskId: string;
        status: string;
        progressPercent: number;
        currentStep: string;
        summary: ReportSummary;
      };
    };
    expect(polled.result.taskId).toBe(taskId);
    expect(polled.result.status).toBe("input_required");
    expect(polled.result.progressPercent).toBe(80);
    expect(polled.result.currentStep).toBe("awaiting-approval");
    expect(polled.result.summary.totalOrders).toBe(55);

    // 4. Cross-tenant refusal: Bob in org-beta gets identical "Task not found." for get/cancel/update
    const crossGet = (await bob.rpc("tasks/get", { taskId })) as { error?: { message: string } };
    const missingGet = (await bob.rpc("tasks/get", { taskId: "non-existent-task-id" })) as {
      error?: { message: string };
    };
    expect(crossGet.error?.message).toBe(missingGet.error?.message);
    expect(crossGet.error?.message).toContain("Task not found.");

    // 5. Admin approves via tasks/update -> Workflow publishes -> tasks/get reports completed
    const approved = (await alice.rpc("tasks/update", {
      taskId,
      action: "accept",
      content: { confirm: true },
    })) as { result: { status: string } };
    expect(approved.result.status).toBe("input_required");

    await engine.runPromises.get(taskId);

    const finished = (await alice.rpc("tasks/get", { taskId })) as {
      result: { status: string; progressPercent: number; currentStep: string };
    };
    expect(finished.result.status).toBe("completed");
    expect(finished.result.progressPercent).toBe(100);
    expect(finished.result.currentStep).toBe("published");
  });

  it("handles multi-year input_required elicitation, tasks/update confirmation, and live D1 membership removal cancellation", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const engine = new MockDurableWorkflowEngine();
    const workflow = engine.createBinding(authDb);

    // Seed one 2025 order in org-alpha to verify multi-year span 2025-2026
    sharedDb.orders.push({
      org_id: "org-alpha",
      order_id: "ord-2025-001",
      customer_id: "1",
      order_date: "2025-08-15",
    });
    sharedDb.orderItems.push({
      org_id: "org-alpha",
      order_item_id: 999,
      order_id: "ord-2025-001",
      product_id: "10",
      unit_price: "500.00",
      quantity: 1,
    });

    const maya = await createConnectedTestServer("user-maya", "org-alpha", workflow, userState, authDb);
    const alice = await createConnectedTestServer("user-alice", "org-alpha", workflow, userState, authDb);

    // 1. Multi-year report without confirm_large -> input_required immediately and pauses Workflow at wait-for-large-confirm
    const multiStart = (await maya.rpc("tools/call", {
      name: "generate_sales_report",
      arguments: { start_year: 2025, end_year: 2026 },
    })) as {
      result: {
        structuredContent: {
          task: { taskId: string; status: string };
          status: string;
          progressPercent: number;
          inputRequest: {
            kind: string;
            startYear: number;
            endYear: number;
            yearSpan: number;
            estimatedOrders: number;
          };
        };
      };
    };
    const task1Id = multiStart.result.structuredContent.task.taskId;
    expect(multiStart.result.structuredContent.task.status).toBe("input_required");
    expect(multiStart.result.structuredContent.progressPercent).toBe(15);
    expect(multiStart.result.structuredContent.inputRequest.kind).toBe("confirm_large_report");
    expect(multiStart.result.structuredContent.inputRequest.yearSpan).toBe(2);
    expect(multiStart.result.structuredContent.inputRequest.estimatedOrders).toBe(56);
    await waitForEngineWaiter(engine, task1Id);
    expect(engine.pendingWaiters.get(task1Id)?.type).toBe("report-large-confirm");

    // Another user in the same company (even owner alice) cannot confirm maya's elicitation prompt
    const wrongUserConfirm = (await alice.rpc("tasks/update", {
      taskId: task1Id,
      action: "accept",
      content: { confirm: true },
    })) as { error?: { message: string } };
    expect(wrongUserConfirm.error?.message).toContain("only the user who started this task");

    // 2. Regular member (maya, starter) confirms via tasks/update -> scans both 2025 + 2026 (56 orders) -> awaiting_approval
    const confirmed = (await maya.rpc("tasks/update", {
      taskId: task1Id,
      action: "accept",
      content: { confirm: true },
    })) as { result: { status: string; progressPercent: number } };
    expect(confirmed.result.status).toBe("working");
    expect(confirmed.result.progressPercent).toBe(25);

    await waitForEngineWaiter(engine, task1Id);
    expect(engine.pendingWaiters.get(task1Id)?.type).toBe("report-approved");

    const draftPoll = (await maya.rpc("tasks/get", { taskId: task1Id })) as {
      result: { status: string; summary: ReportSummary };
    };
    expect(draftPoll.result.summary.totalOrders).toBe(56);

    // Regular member CANNOT approve draft; admin (alice) CAN
    const memberApprove = (await maya.rpc("tasks/update", {
      taskId: task1Id,
      action: "accept",
      content: { confirm: true },
    })) as { error?: { message: string } };
    expect(memberApprove.error?.message).toContain("admin or owner role");

    await alice.rpc("tasks/update", { taskId: task1Id, action: "accept", content: { confirm: true } });
    await engine.runPromises.get(task1Id);
    expect(sharedDb.reports.find((r) => r.report_id === task1Id)?.status).toBe("published");

    // 3. Removed-member check: maya starts another multi-year task, then gets removed from D1 while paused in input_required
    const multi2 = (await maya.rpc("tools/call", {
      name: "generate_sales_report",
      arguments: { start_year: 2025, end_year: 2026 },
    })) as { result: { structuredContent: { task: { taskId: string } } } };
    const task2Id = multi2.result.structuredContent.task.taskId;
    await waitForEngineWaiter(engine, task2Id);

    // Remove maya from D1 membership while Workflow is paused in input_required:
    mockMembers = mockMembers.filter((m) => m.userId !== "user-maya");

    // Admin (alice) tries to resume/update maya's paused task -> live D1 check sees starter removed & cancels cleanly!
    const afterRemoval = (await alice.rpc("tasks/update", {
      taskId: task2Id,
      action: "accept",
      content: { confirm: true },
    })) as { result: { status: string; cancellationReason: string } };
    expect(afterRemoval.result.status).toBe("cancelled");
    expect(afterRemoval.result.cancellationReason).toContain("no longer an active member");
    expect(engine.terminatedRuns.has(task2Id)).toBe(true);
  });

  it("cancels tasks via tasks/cancel (terminating the Workflow) and honors idempotency keys without duplicate runs", async () => {
    const authDb = createMockD1();
    const userState = createMockUserStateNamespace();
    const engine = new MockDurableWorkflowEngine();
    const workflow = engine.createBinding(authDb);

    const alice = await createConnectedTestServer("user-alice", "org-alpha", workflow, userState, authDb);
    const maya = await createConnectedTestServer("user-maya", "org-alpha", workflow, userState, authDb);
    const bob = await createConnectedTestServer("user-bob", "org-beta", workflow, userState, authDb);

    // 1. Idempotent start returns exact same taskId without creating second Workflow
    const first = (await alice.rpc("tools/call", {
      name: "generate_sales_report",
      arguments: { start_year: 2026, idempotency_key: "annual-2026-rev-1" },
    })) as { result: { structuredContent: { task: { taskId: string }; idempotentReplay?: boolean } } };
    const second = (await alice.rpc("tools/call", {
      name: "generate_sales_report",
      arguments: { start_year: 2026, idempotency_key: "annual-2026-rev-1" },
    })) as { result: { structuredContent: { task: { taskId: string }; idempotentReplay?: boolean } } };

    const taskId = first.result.structuredContent.task.taskId;
    expect(second.result.structuredContent.task.taskId).toBe(taskId);
    expect(second.result.structuredContent.idempotentReplay).toBe(true);
    expect(sharedDb.reports).toHaveLength(1);

    await waitForEngineWaiter(engine, taskId);

    // 2. Cross-tenant user (bob) & non-starter member (maya) cannot cancel alice's task
    const bobCancel = (await bob.rpc("tasks/cancel", { taskId })) as { error?: { message: string } };
    expect(bobCancel.error?.message).toContain("Task not found.");

    const mayaCancel = (await maya.rpc("tasks/cancel", { taskId })) as { error?: { message: string } };
    expect(mayaCancel.error?.message).toContain("Forbidden");

    // 3. Starter (alice) cancels via tasks/cancel -> Workflow instance terminated & report never publishes
    const cancelled = (await alice.rpc("tasks/cancel", { taskId })) as {
      result: { status: string; cancellationReason: string };
    };
    expect(cancelled.result.status).toBe("cancelled");
    expect(engine.terminatedRuns.has(taskId)).toBe(true);
    expect(sharedDb.reports.find((r) => r.report_id === taskId)?.published_at).toBeNull();

    // Even if approve_report fallback is attempted after cancel, it refuses cleanly and never publishes
    const approveAfterCancel = (await alice.rpc("tools/call", {
      name: "approve_report",
      arguments: { report_id: taskId },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(approveAfterCancel.result.isError).toBe(true);
    expect(approveAfterCancel.result.content[0].text).toContain("cancelled");

    // 4. Widget helper tools (respond_report_task decline & cross-tenant cancel_report_task) + invalid range isError
    const badRange = (await alice.rpc("tools/call", {
      name: "generate_sales_report",
      arguments: { start_year: 2026, end_year: 2024 },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(badRange.result.isError).toBe(true);
    expect(badRange.result.content[0].text).toContain("end_year must be greater than or equal to start_year");

    const declinedTask = (await alice.rpc("tools/call", {
      name: "generate_sales_report",
      arguments: { start_year: 2025, end_year: 2026 },
    })) as { result: { structuredContent: { task: { taskId: string } } } };
    const declinedId = declinedTask.result.structuredContent.task.taskId;
    await waitForEngineWaiter(engine, declinedId);

    const bobHelperCancel = (await bob.rpc("tools/call", {
      name: "cancel_report_task",
      arguments: { task_id: declinedId },
    })) as { result: { isError?: boolean; content: Array<{ text: string }> } };
    expect(bobHelperCancel.result.isError).toBe(true);
    expect(bobHelperCancel.result.content[0].text).toContain("Task not found.");

    const helperDeclined = (await alice.rpc("tools/call", {
      name: "respond_report_task",
      arguments: { task_id: declinedId, action: "decline", confirm: false },
    })) as { result: { structuredContent: { status: string; task: { status: string } } } };
    expect(helperDeclined.result.structuredContent.status).toBe("cancelled");
    expect(engine.terminatedRuns.has(declinedId)).toBe(true);

    // 5. Verify migration 010 SQL & schema constraints
    const mig010 = fs.readFileSync(
      path.join(process.cwd(), "db", "migrations", "010_report_tasks.sql"),
      "utf8",
    );
    expect(mig010).toContain("ADD COLUMN IF NOT EXISTS end_year");
    expect(mig010).toContain("input_required");
    expect(mig010).toContain("cancelled");
    expect(mig010).toContain("reports_org_idempotency_key_uidx");
  });
});
